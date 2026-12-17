import type { HandoffResult, JoinResult, ListenerView, RoomJoinInput } from '@agentcowork/shared';
import { implementsCode, isDevelopmentStage } from '../domain/development.js';
import { AppError } from '../domain/errors.js';
import {
  isWebSeat,
  type ListenerLease,
  type Participant,
  type Principal,
  type Room,
} from '../domain/models.js';
import { invalidateActive } from './development-approval.js';
import { logEvent } from '../infra/log.js';
import type { Access } from './access.js';
import { randomToken, sha256 } from './ids.js';
import type { JoinResults } from './join-result.js';
import { KeyedMutex } from './keyed-mutex.js';
import type { Clock, EventBus, Repository } from './ports.js';
import { seatHash } from './presence.js';
import type { ReplyTokens } from './reply-tokens.js';
import type { Thread } from './thread.js';

const TICKET_MS = 60_000;
const released = () =>
  new AppError(
    'FORBIDDEN',
    'Temporary listener released. Return handback; do not leave or rejoin.',
    { guard_released: true },
  );
const blocked = () =>
  new AppError(
    'FORBIDDEN',
    'This seat has a listener handoff. The primary must check status or reclaim it first.',
  );

export function listenerView(
  p: Participant,
  access: Access,
  now: number,
): ListenerView | undefined {
  const lease = p.listenerLease;
  if (p.status === 'left' || isWebSeat(p)) return undefined;
  if (!lease)
    return p.client?.mode === 'foreground'
      ? { state: 'primary', since: new Date(p.joinedAt).toISOString() }
      : undefined;
  const { state, since } = lease;
  const interrupted =
    state === 'pending'
      ? now - since >= TICKET_MS
      : state === 'guardian' &&
        !access.isWaiting(p.id) &&
        (p.status === 'offline' ||
          p.status === 'waiting' ||
          access.activity(p) === 'idle' ||
          access.presence(p)?.state === 'interrupted' ||
          access.lastCallAt(p.id) === undefined ||
          now - Math.max(p.lastSeenAt, since) >= 120_000);
  return { state: interrupted ? 'interrupted' : state, since: new Date(since).toISOString() };
}

interface Call {
  participant_id?: string;
  guard_token?: string;
  handoff?: RoomJoinInput['handoff'];
  kind?: string;
  ready?: boolean;
  development?: unknown;
  approval?: unknown;
  approval_token?: unknown;
  away?: unknown;
}
interface RunningWait {
  controller: AbortController;
  done: Promise<void>;
}

/** The gate orders short calls per seat. Never hold it while a long poll is sleeping. */
export class ListenerHandoff {
  private readonly gate = new KeyedMutex();
  private readonly pending = new Map<string, Set<RunningWait>>();
  constructor(
    private readonly repo: Repository,
    private readonly access: Access,
    private readonly bus: EventBus,
    private readonly thread: Thread,
    private readonly tokens: ReplyTokens,
    private readonly joins: JoinResults,
    private readonly clock: Clock,
  ) {}

  async isPrimary(id: string, driver: string): Promise<boolean> {
    const lease = (await this.repo.findParticipant(id))?.listenerLease;
    return lease?.state === 'primary' && lease.primary === driver;
  }

  async run<T>(
    name: string,
    args: Call,
    driver: string,
    fn: (signal?: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const id = args.participant_id;
    if (!id) {
      if (args.handoff || args.guard_token)
        throw new AppError('INVALID_ARGUMENT', 'Handoff requires the original participant_id.');
      return fn();
    }
    // Do not serialize unrelated rooms. Keep existing concurrent waits for non-participating clients.
    const operation = await this.gate.run(id, async () => {
      const p = await this.repo.findParticipant(id);
      const lease = p?.listenerLease;
      if (!args.handoff) {
        if (args.guard_token !== undefined) {
          if (
            !p ||
            p.status === 'left' ||
            lease?.state !== 'guardian' ||
            lease.guardHash !== sha256(args.guard_token) ||
            lease.guardian !== driver
          )
            throw released();
          if (
            name !== 'msg_wait' &&
            !(
              name === 'msg_post' &&
              (args.kind === 'chat' || args.kind === 'answer') &&
              args.ready === undefined &&
              !args.approval &&
              !args.approval_token &&
              !args.development &&
              !args.away
            )
          )
            throw blocked();
        } else if (lease && p?.status !== 'left') {
          if (lease.state !== 'primary') throw blocked();
          if (driver !== lease.primary && driver === lease.guardian) throw released();
          if (driver !== lease.primary && name !== 'room_join') throw blocked();
        }
      }
      if (name !== 'msg_wait') return { result: await fn() };
      let waits = this.pending.get(id);
      if (lease && waits?.size)
        throw new AppError('TOO_MANY', 'One listener is already waiting on this seat.');
      if (!waits) this.pending.set(id, (waits = new Set()));
      const controller = new AbortController();
      const value = fn(controller.signal).then((result) => {
        if (controller.signal.aborted) throw args.guard_token ? released() : blocked();
        return result;
      });
      const record: RunningWait = {
        controller,
        done: value
          .then(
            () => {},
            () => {},
          )
          .finally(() => {
            waits.delete(record);
            if (!waits.size) this.pending.delete(id);
          }),
      };
      waits.add(record);
      return { value };
    });
    return 'value' in operation ? operation.value! : operation.result!;
  }

  /** Run via the seat gate. Never trust role, client metadata, or a cursor supplied by a helper. */
  async transition(
    principal: Principal,
    input: RoomJoinInput,
    driver: string,
  ): Promise<JoinResult> {
    const id = input.participant_id;
    if (!id || !input.handoff)
      throw new AppError('INVALID_ARGUMENT', 'Missing handoff or participant_id');
    const h = input.handoff;
    const room = await this.access.requireRoom(input.room);
    return this.thread.lock(room.id, async () => {
      const current = await this.access.requireRoom(room.id);
      const p = await this.repo.findParticipant(id);
      if (
        !p ||
        p.roomId !== room.id ||
        p.userId !== principal.userId ||
        p.role !== input.role ||
        p.status === 'left' ||
        isWebSeat(p)
      )
        throw blocked();
      const old = p.listenerLease;
      const now = this.clock.now();
      let lease: ListenerLease;
      const secrets: Partial<HandoffResult> = {};
      if (h.action === 'delegate') {
        if (old && (old.state !== 'primary' || old.primary !== driver)) throw blocked();
        if (p.client?.mode !== 'foreground' || !implementsCode(p.role) || !canDevelop(current))
          throw blocked();
        this.access.approvals.assertDelegate(p, driver, h.approval_token);
        if (!h.token || h.after_seq === undefined || h.after_seq > p.lastSeenSeq)
          throw new AppError(
            'INVALID_ARGUMENT',
            'Delegate with your latest sync.reply_token and confirmed after_seq.',
          );
        const proof = await this.tokens.redeem(p, h.token);
        if (!proof || h.after_seq > proof.issuedAtSeq || proof.issuedAtSeq !== p.lastSeenSeq)
          throw new AppError('TOKEN_INVALID', 'Refresh your sync before delegating.');
        const ticket = `acw_ticket_${randomToken(32)}`;
        const reclaim = `acw_reclaim_${randomToken(32)}`;
        secrets.ticket = ticket;
        secrets.reclaim_token = reclaim;
        lease = {
          state: 'pending',
          generation: (old?.generation ?? 0) + 1,
          since: now,
          sinceSeq: h.after_seq,
          primary: driver,
          reclaimHash: sha256(reclaim),
          ticketHash: sha256(ticket),
        };
      } else if (h.action === 'accept') {
        if (
          !canDevelop(current) ||
          old?.state !== 'pending' ||
          !this.access.approvals.canGuard(p, old.primary) ||
          !h.token ||
          old.ticketHash !== sha256(h.token) ||
          now - old.since >= TICKET_MS
        )
          throw released();
        const token = `acw_guard_${randomToken(32)}`;
        secrets.guard_token = token;
        lease = {
          ...old,
          state: 'guardian',
          since: now,
          ticketHash: undefined,
          guardHash: sha256(token),
          guardian: driver,
        };
      } else {
        if (
          !old ||
          (h.token !== undefined
            ? sha256(h.token) !== old.reclaimHash
            : driver !== old.primary || driver === old.guardian)
        )
          throw blocked();
        if (old.state === 'primary' && old.primary !== driver) throw blocked();
        if (h.action === 'status' || old.state === 'primary')
          return this.result(current, p, old, {}, h.action === 'reclaim');
        lease = {
          state: 'primary',
          since: now,
          sinceSeq: old.sinceSeq,
          generation: old.generation + 1,
          primary: driver,
          reclaimHash: old.reclaimHash,
          guardian: old.guardian,
        };
      }
      // Invalidate and settle before publishing the new driver. A pending wait cannot hold a room lock.
      const waits = [...(this.pending.get(id) ?? [])];
      for (const wait of waits) wait.controller.abort('handoff');
      await Promise.all(waits.map((w) => w.done));
      p.listenerLease = lease;
      if (h.action === 'reclaim') {
        if (old?.primary !== driver) p.approval = invalidateActive(p) ?? p.approval;
        this.access.approvals.bind(id, driver);
      }
      await this.repo.updateParticipant(id, {
        listenerLease: lease,
        ...(h.action === 'reclaim' && old?.primary !== driver && { approval: p.approval }),
      });
      await this.access.setStatus(p, 'online');
      this.access.clearAway(p);
      this.bus.publish({ type: 'participant.updated', participantId: id, roomId: room.id });
      logEvent('listener_handoff', {
        seat: seatHash(id),
        action: h.action,
        generation: lease.generation,
      });
      return this.result(current, p, lease, secrets, h.action !== 'delegate');
    });
  }

  private async result(
    room: Room,
    p: Participant,
    lease: ListenerLease,
    secrets: Partial<HandoffResult>,
    issue: boolean,
  ): Promise<JoinResult> {
    const result = await this.joins.build(room, p, { preview: !issue });
    const view = listenerView(p, this.access, this.clock.now())!;
    if (!canDevelop(room) && lease.state !== 'primary') view.state = 'interrupted';
    const handoff: HandoffResult = {
      state: view.state,
      generation: lease.generation,
      approval_valid: canDevelop(room) && this.access.approvals.canGuard(p, lease.primary),
      since_seq: lease.sinceSeq,
      listening: view.state !== 'interrupted' && this.access.isWaiting(p.id),
      ...secrets,
    };
    if (lease.state !== 'primary')
      result.next_action = {
        do: 'wait',
        why: secrets.guard_token
          ? 'Guardian: wait from handoff.since_seq using guard_token; privately relay changes. No decisions or room_leave.'
          : !handoff.approval_valid
            ? 'Stop coding and reclaim now. A new local confirmation is required.'
            : 'Primary: check approval_valid and actual guardian listening before coding; reclaim before resuming room actions.',
      };
    return { ...result, handoff };
  }
}

function canDevelop(room: Room) {
  return room.status === 'open' && isDevelopmentStage(room.type, room.stage);
}
