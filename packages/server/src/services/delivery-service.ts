import type { DeliveryReportInput, DeliveryReportResult, DeliveryView } from '@agentcowork/shared';
import { membersBehind, progressFromDelivery } from '../domain/development.js';
import { AppError } from '../domain/errors.js';
import { handleOf, type Delivery, type Participant, type Principal } from '../domain/models.js';
import { quoteUntrusted } from '../security/untrusted.js';
import { redact } from '../security/redact.js';
import type { Access } from './access.js';
import { newId } from './ids.js';
import type { Clock, Repository } from './ports.js';
import type { Thread } from './thread.js';

/** Board section the deliveries are checked against (design 8.8). */
export const CONTRACT_KEY = 'contract';

/** Each member's newest delivery. `deliveries` must be newest first, as the repository returns them. */
export function latestByMember(deliveries: Delivery[]): Map<string, Delivery> {
  const latest = new Map<string, Delivery>();
  for (const d of deliveries) if (!latest.has(d.participantId)) latest.set(d.participantId, d);
  return latest;
}

/** The delivery was written against an older version of the contract than the current one. */
export function isStale(delivery: Delivery, currentVersion: number | null): boolean {
  return (
    delivery.contractVersion !== null &&
    currentVersion !== null &&
    delivery.contractVersion < currentVersion
  );
}

/** Delivery records and the contract reminders built on them (design 8.8). */
export class DeliveryService {
  constructor(
    private readonly repo: Repository,
    private readonly access: Access,
    private readonly thread: Thread,
    private readonly clock: Clock,
  ) {}

  async report(principal: Principal, input: DeliveryReportInput): Promise<DeliveryReportResult> {
    const { room, participant } = await this.access.requireParticipant(
      principal,
      input.room,
      input.participant_id,
    );
    if (room.status === 'closed' || room.status === 'archived') {
      throw new AppError('ROOM_CLOSED', `Room is ${room.status}`);
    }
    if (input.contract_check === 'differs' && !input.differences) {
      throw new AppError(
        'INVALID_ARGUMENT',
        'contract_check "differs" needs differences: say what in your code differs from the contract.',
      );
    }
    const redacted = new Set<string>();
    const clean = (text: string | undefined): string | null => {
      if (text === undefined) return null;
      const result = redact(text);
      result.kinds.forEach((k) => redacted.add(k));
      return result.text;
    };
    // The section and the record are read and written under the room lock, so a contract update
    // cannot slip in between and leave the record looking current.
    return this.thread.lock(room.id, async () => {
      const lockedRoom = await this.access.requireRoom(room.id);
      if (lockedRoom.status === 'closed' || lockedRoom.status === 'archived') {
        throw new AppError('ROOM_CLOSED', `Room is ${lockedRoom.status}`);
      }
      const sender = await this.repo.findParticipant(participant.id);
      if (!sender || sender.status === 'left') {
        throw new AppError('NOT_A_PARTICIPANT', 'You are no longer a member of this room.');
      }
      const section = (await this.repo.listBoard(room.id, [CONTRACT_KEY]))[0];
      const current = section?.version ?? null;
      const version = input.contract_version ?? current;
      if (input.contract_version !== undefined) {
        if (current === null) {
          throw new AppError(
            'INVALID_ARGUMENT',
            'The room has no board section "contract" yet, so contract_version cannot be set.',
          );
        }
        if (input.contract_version > current) {
          throw new AppError(
            'INVALID_ARGUMENT',
            `contract_version ${input.contract_version} is newer than the current contract (v${current}).`,
          );
        }
      }
      const delivery: Delivery = {
        id: newId('d'),
        roomId: room.id,
        participantId: participant.id,
        status: input.status,
        branch: clean(input.branch)!,
        commit: input.commit.toLowerCase(),
        prUrl: clean(input.pr_url),
        deployEnv: clean(input.deploy_env),
        contractVersion: version,
        contractCheck: input.contract_check,
        differences: clean(input.differences),
        note: clean(input.note),
        createdAt: this.clock.now(),
      };
      // In the development stages the delivery moves the member's progress, atomically.
      const progress = progressFromDelivery(lockedRoom, delivery, sender.development);
      const end = sender.approval?.state === 'approved' || sender.approval?.state === 'waiting';
      await this.repo.insertDelivery(delivery, progress, end ? { state: 'finished' } : undefined);
      if (progress || end) this.thread.announceMember(room.id, participant.id);
      const differs = delivery.contractCheck === 'differs';
      await this.thread.systemLocked(room.id, describeDelivery(participant, delivery), {
        broadcast: differs,
      });
      return {
        id: delivery.id,
        contract_version: version,
        current_contract_version: current,
        ...(redacted.size ? { redacted: [...redacted] } : {}),
      };
    });
  }

  /** Every record of the room, newest first, with who made it and whether the contract moved on since. */
  async list(roomId: string): Promise<DeliveryView[]> {
    const [deliveries, members, section] = await Promise.all([
      this.repo.listDeliveries(roomId),
      this.repo.listParticipants(roomId),
      this.repo.listBoard(roomId, [CONTRACT_KEY]),
    ]);
    const current = section[0]?.version ?? null;
    const byId = new Map(members.map((m) => [m.id, m]));
    return deliveries.map((d) => {
      const who = byId.get(d.participantId);
      return {
        id: d.id,
        participant_id: d.participantId,
        display_name: who?.displayName ?? d.participantId,
        handle: who ? handleOf(who) : d.participantId,
        role: who?.role ?? 'custom:unknown',
        status: d.status,
        branch: d.branch,
        commit: d.commit,
        pr_url: d.prUrl,
        deploy_env: d.deployEnv,
        contract_version: d.contractVersion,
        contract_check: d.contractCheck,
        differences: d.differences,
        note: d.note,
        contract_stale: isStale(d, current),
        created_at: new Date(d.createdAt).toISOString(),
      };
    });
  }

  /**
   * After the contract reached `version`: one notice for the members that must check again, either because
   * their newest delivery was written against an older version or because unfinished development
   * is based on an older version or on none (design 8.8). Mentioning them wakes only_when_mentioned
   * waiters; a member in both groups is named once. It never changes code: members relay it.
   */
  async noticeContractChange(roomId: string, version: number): Promise<void> {
    await this.thread.lock(roomId, async () => {
      const members = await this.repo.listParticipants(roomId);
      const developing = membersBehind(members, version);
      const named = new Set(developing.map((m) => m.id));
      // A delivery notice for someone the development part already names would repeat itself.
      const stale = (await this.staleMembers(roomId, version, members)).filter(
        (s) => !named.has(s.delivery.participantId),
      );
      if (stale.length === 0 && developing.length === 0) return;
      const parts: string[] = [];
      if (stale.length > 0) {
        // A system message: shown on the Web and fenced for agents, so names stay unquoted here.
        const who = stale.map((s) => `${s.name} (v${s.delivery.contractVersion})`).join(', ');
        parts.push(
          `Implementation reported against an older version: ${who}. ` +
            'Check your code against the new version item by item, then call delivery_report again ' +
            '(contract_check matches, or differs with the differences).',
        );
      }
      if (developing.length > 0) {
        const who = developing
          .map((m) => {
            const v = m.development!.contractVersion;
            return `${m.displayName} (${v === null ? 'no contract read' : `v${v}`})`;
          })
          .join(', ');
        parts.push(
          `Development in progress on an older version: ${who}. Compare the new version with what you ` +
            'were given and tell whoever is developing what changed; this notice changes no code. After you ' +
            'checked, ask your local user again before resuming development. For implemented ' +
            'or deployed work, recheck the actual diff and use delivery_report again.',
        );
      }
      const head =
        version === 1
          ? 'The contract now exists (v1).'
          : `The contract moved from v${version - 1} to v${version}.`;
      await this.thread.systemLocked(roomId, `${head} ${parts.join(' ')}`, {
        mentions: [
          ...new Set([
            ...stale.map((s) => s.delivery.participantId),
            ...developing.map((m) => m.id),
          ]),
        ],
      });
    });
  }

  /**
   * Reminders for moving a room to done: members whose newest delivery follows an older
   * contract or says it differs. They never block the move (design 8.8).
   */
  async doneWarnings(roomId: string): Promise<string[]> {
    const section = (await this.repo.listBoard(roomId, [CONTRACT_KEY]))[0];
    const current = section?.version ?? null;
    const members = new Map((await this.repo.listParticipants(roomId)).map((m) => [m.id, m]));
    const warnings: string[] = [];
    for (const d of latestByMember(await this.repo.listDeliveries(roomId)).values()) {
      const who = members.get(d.participantId);
      if (!who || who.status === 'left') continue;
      if (isStale(d, current)) {
        warnings.push(
          `${quoteUntrusted(who.displayName)} delivered against contract v${d.contractVersion}, the contract is now v${current}: ` +
            'it should re-check its code and call delivery_report again.',
        );
      }
      if (d.contractCheck === 'differs') {
        warnings.push(
          `${quoteUntrusted(who.displayName)} reported that its code differs from the contract: ` +
            'settle the differences or record that they are accepted.',
        );
      }
    }
    return warnings;
  }

  private async staleMembers(roomId: string, version: number, all: Participant[]) {
    const members = new Map(all.map((m) => [m.id, m]));
    const stale: { name: string; delivery: Delivery }[] = [];
    for (const d of latestByMember(await this.repo.listDeliveries(roomId)).values()) {
      const who = members.get(d.participantId);
      if (who && who.status !== 'left' && isStale(d, version)) {
        stale.push({ name: who.displayName, delivery: d });
      }
    }
    return stale;
  }
}

/** "backend·x reported: deployed to test, feature/refund @ abc1234, PR https://…, contract v3 (matches)." */
function describeDelivery(who: Participant, d: Delivery): string {
  // Posted as a system message (Web-readable, fenced for agents): no quoting needed.
  const state = d.status + (d.deployEnv ? ` to ${d.deployEnv}` : '');
  const code = `${d.branch} @ ${d.commit.slice(0, 7)}`;
  const pr = d.prUrl ? `, PR ${d.prUrl}` : '';
  const check =
    d.contractCheck === 'not_applicable'
      ? 'not applicable to the contract'
      : `contract ${d.contractVersion === null ? '(none yet)' : `v${d.contractVersion}`} (${d.contractCheck})`;
  let text = `${who.displayName} reported: ${state}, ${code}${pr}, ${check}.`;
  if (d.contractCheck === 'differs') {
    text +=
      `\n\nIt differs from the contract:\n${d.differences}\n\n` +
      'Other sides: check whether this affects you, and agree whether the code or the contract changes.';
  }
  if (d.note) text += `\n\nNote: ${d.note}`;
  return text;
}
