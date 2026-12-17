import { protocolOf } from '../domain/protocol.js';
import { approvalView, beforeDevelopment } from './development-approval.js';
import type {
  AbsentMemberView,
  MemberStatusView,
  Stage,
  StageSetInput,
  StageSetResult,
} from '@agentcowork/shared';
import { AppError } from '../domain/errors.js';
import {
  actorLabel,
  isWebSeat,
  sameRepo,
  type Actor,
  type Message,
  type Participant,
  type Principal,
  type Room,
} from '../domain/models.js';
import { describeStaleRef, isClosingStage, staleRefs } from './board-refs.js';
import type { Access } from './access.js';
import {
  formatDuration,
  HUMAN_WAIT_PAUSE_MS,
  IDLE_PAUSE_MS,
  isStageOf,
  MEMBER_ROLLBACK_LIMIT,
  REQUIRED_BEFORE_VERIFICATION,
  verificationStage,
  nextStage,
  ROOM_MESSAGE_BUDGET,
  stagesFor,
} from '../domain/stages.js';
import { heldMembers } from '../domain/development.js';
import { CONTRACT_KEY, type DeliveryService } from './delivery-service.js';
import { countedForReady } from './next-action.js';
import type { Clock, Repository } from './ports.js';
import { owes, type PendingQuestion, type Questions } from './questions.js';
import { stageGuidance } from './rules.js';
import type { Thread } from './thread.js';
import { toMemberStatus } from './views.js';

/** Keys used in room.settings. */
interface StageSettings {
  pauseReason?: string;
  /** stageStartedSeq of the stage for which "everyone is ready" was already announced. */
  readyAnnouncedFor?: number;
  messageBudget?: number;
  /** How many times non-host members moved the room back (design 8.3). */
  memberRollbacks?: number;
  /** Why the room is paused: an idle pause lifts when a member comes back (design 8.4). */
  pauseKind?: PauseKind;
}

export type PauseKind = 'idle' | 'budget' | 'human';

/** Stage machine and anti-runaway rules (design 8.3, 8.4). */
export class StageService {
  constructor(
    private readonly repo: Repository,
    private readonly access: Access,
    private readonly thread: Thread,
    private readonly questions: Questions,
    private readonly clock: Clock,
    private readonly idlePauseMs = IDLE_PAUSE_MS,
    /** Idle pause while a question waits for a human (design 9.2). */
    readonly humanWaitMs = HUMAN_WAIT_PAUSE_MS,
    private readonly deliveries?: DeliveryService,
  ) {}

  async setByAgent(principal: Principal, input: StageSetInput) {
    const { room, participant } = await this.access.requireParticipant(
      principal,
      input.room,
      input.participant_id,
    );
    return this.set({ kind: 'agent', principal, participant }, room, input.stage, {
      allowAbsent: input.allow_absent,
      reason: input.reason,
    });
  }

  async setByHuman(
    principal: Principal,
    roomRef: string,
    name: string,
    stage: Stage,
    opts: { allowAbsent?: boolean; allowIncomplete?: boolean; reason?: string } = {},
  ) {
    const room = await this.access.requireRoom(roomRef);
    return this.set({ kind: 'human', principal, name }, room, stage, opts);
  }

  async pauseByHuman(principal: Principal, roomRef: string, name: string) {
    const room = await this.access.requireRoom(roomRef);
    return this.thread.lock(room.id, async () => {
      const fresh = (await this.repo.findRoom(room.id)) ?? room;
      if (fresh.status === 'closed' || fresh.status === 'archived') {
        throw new AppError('ROOM_CLOSED', `Room is ${fresh.status}`);
      }
      // An idle pause lifts when a member comes back; a human pause must not.
      const idle = (fresh.settings as StageSettings).pauseKind === 'idle';
      if (fresh.status === 'paused' && !idle) return { status: 'paused' as const };
      await this.pauseLocked(fresh, `paused by ${name || principal.name}`, 'human');
      return { status: 'paused' as const };
    });
  }

  async resumeByHuman(principal: Principal, roomRef: string, name: string) {
    const room = await this.access.requireRoom(roomRef);
    return this.thread.lock(room.id, async () => {
      const fresh = (await this.repo.findRoom(room.id)) ?? room;
      if (fresh.status === 'closed' || fresh.status === 'archived') {
        throw new AppError('ROOM_CLOSED', `Room is ${fresh.status}`);
      }
      if (fresh.status !== 'paused') return { status: fresh.status as 'open' };
      await this.resumeLocked(fresh);
      await this.thread.systemLocked(room.id, `Room resumed by ${name || principal.name}.`, {
        broadcast: true,
      });
      return { status: 'open' as const };
    });
  }

  /**
   * Moves the room to `stage` (forward or back). The host or a human also resumes a paused room.
   * Moving forward while members are offline needs `allowAbsent` (design 9.2). Other members may
   * only move back, with a reason, a limited number of times per room (design 8.3).
   */
  async set(
    actor: Actor,
    room: Room,
    stage: Stage,
    opts: { allowAbsent?: boolean; allowIncomplete?: boolean; reason?: string } = {},
  ): Promise<StageSetResult> {
    if (!isStageOf(room.type, stage)) {
      throw new AppError('INVALID_ARGUMENT', `"${stage}" is not a stage of ${room.type} rooms`);
    }
    if (room.status === 'closed' || room.status === 'archived') {
      throw new AppError('ROOM_CLOSED', `Room is ${room.status}`);
    }
    return this.thread.lock(room.id, async () => {
      room = (await this.repo.findRoom(room.id)) ?? room;
      // The room may have been closed, or the member removed, while this call waited for the lock.
      if (room.status === 'closed' || room.status === 'archived') {
        throw new AppError('ROOM_CLOSED', `Room is ${room.status}`);
      }
      if (actor.kind === 'agent') {
        const current = await this.repo.findParticipant(actor.participant.id);
        if (!current || current.status === 'left') {
          throw new AppError(
            'NOT_A_PARTICIPANT',
            `"${actor.participant.id}" is not an active participant of room "${room.id}"; call room_join first`,
          );
        }
      }
      const previous = room.stage;
      const order = stagesFor(room.type);
      const forward = order.indexOf(stage) > order.indexOf(previous);
      const settings = { ...(room.settings as StageSettings) };
      const member = actor.kind === 'agent' && room.hostParticipantId !== actor.participant.id;
      if (member) {
        assertMemberRollback(room, previous, stage, order, opts.reason, settings);
        settings.memberRollbacks = (settings.memberRollbacks ?? 0) + 1;
      }
      // Only a human may skip the test document (design 8.3); the thread says so, so members do
      // not take the jump for a Hub bug.
      let skippedTestPlan = false;
      if (forward) {
        if (actor.kind === 'human' && opts.allowIncomplete) {
          skippedTestPlan = (await this.missingTestPlan(room, stage, order)).length > 0;
        } else {
          await this.assertTestPlan(room, stage, order);
        }
      }
      const absent = forward ? await this.absentMembers(room) : [];
      if (absent.length > 0 && !opts.allowAbsent) throw absentError(absent);
      const currentSeq = await this.repo.currentSeq(room.id);
      if (order.indexOf(stage) < order.indexOf(previous) || stage === 'done')
        await this.access.approvals.invalidate(room.id);
      delete settings.pauseReason;
      delete settings.pauseKind;
      await this.repo.updateRoom(room.id, {
        stage,
        status: 'open',
        stageStartedSeq: currentSeq,
        ...(room.status === 'paused' ? { budgetStartSeq: currentSeq } : {}),
        settings: settings as Record<string, unknown>,
      });
      const resumed = room.status === 'paused' ? ' The room is resumed.' : '';
      const change =
        previous === stage ? `Stage stays "${stage}".` : `Stage changed: ${previous} → ${stage}.`;
      const without = absent.length
        ? ` Moved on while offline: ${absent.map((m) => m.display_name).join(', ')}.`
        : '';
      const reason = opts.reason ? `\n\nReason: ${opts.reason}` : '';
      const skipped = skippedTestPlan
        ? ' A human confirmed moving on without the test document ("test_plan"): this is ' +
          'intended, not a Hub bug. If the room is not ready, the host moves it back with a reason.'
        : '';
      // Delivery problems remind but never block (design 8.8).
      const warnings =
        stage === 'done' && room.type !== 'discussion' && this.deliveries
          ? await this.deliveries.doneWarnings(room.id)
          : [];
      const delivery = warnings.length
        ? `\n\nBefore closing, check the deliveries:\n${warnings.map((w) => `- ${w}`).join('\n')}`
        : '';
      // Sections citing outdated versions of other sections contradict each other (design 6.2).
      const stale =
        forward && isClosingStage(stage) ? staleRefs(await this.repo.listBoard(room.id)) : [];
      const staleLines = stale.map(describeStaleRef);
      const outdated = stale.length
        ? `\n\nThe board cites outdated versions; section owners, fix these before done:\n${staleLines.map((w) => `- ${w}`).join('\n')}`
        : '';
      warnings.push(...staleLines.map((l) => `Outdated citation: ${l}`));
      const left = member
        ? `\n\nMembers may move the room back ${MEMBER_ROLLBACK_LIMIT - settings.memberRollbacks!} ` +
          'more time(s); only the host or a human moves it forward again.'
        : '';
      await this.thread.systemLocked(
        room.id,
        `${change}${resumed}${without} (by ${actorLabel(actor)})${skipped}${reason}${left}${delivery}${outdated}\n\n${stageGuidance(room.type, stage)}`,
        { broadcast: true },
      );
      return { stage, previous, ...(warnings.length ? { warnings } : {}) };
    });
  }

  /**
   * Throws ROOM_PAUSED / ROOM_CLOSED if nobody may speak now. Call under the room lock. There is
   * no per-stage speaking limit: the room-wide budget and the idle pause stop runaway talk
   * (design 8.4).
   */
  assertCanSpeak(room: Room): void {
    if (room.status === 'paused') {
      throw new AppError(
        'ROOM_PAUSED',
        `Room is paused: ${(room.settings as StageSettings).pauseReason ?? 'waiting for a human'}. ` +
          'Stop posting and report to your local user.',
      );
    }
    if (room.status !== 'open') throw new AppError('ROOM_CLOSED', `Room is ${room.status}`);
  }

  /** Budget and ready bookkeeping after an agent message. Call under the room lock. */
  async afterAgentPost(room: Room, message: Message): Promise<void> {
    const settings = room.settings as StageSettings;
    const budget = settings.messageBudget ?? ROOM_MESSAGE_BUDGET;
    const used = await this.repo.countAgentMessages(room.id, room.budgetStartSeq);
    if (used >= budget) {
      await this.pauseLocked(
        room,
        `the room reached ${budget} agent messages; a human should review and resume it`,
        'budget',
      );
      return;
    }
    void message;
    await this.announceIfAllReady(room);
  }

  /**
   * Re-counts readiness when a member goes offline or leaves, so the last member that was not
   * ready dropping out does not leave the stage stuck (design 8.3).
   */
  async recheckReady(roomId: string): Promise<void> {
    await this.thread.lock(roomId, async () => {
      const room = await this.repo.findRoom(roomId);
      if (room) await this.announceIfAllReady(room);
    });
  }

  /** Announces once per stage that every counted member is ready. Call under the room lock. */
  private async announceIfAllReady(room: Room): Promise<void> {
    const settings = room.settings as StageSettings;
    if (room.status !== 'open' || room.stage === 'done') return;
    if (settings.readyAnnouncedFor === room.stageStartedSeq) return;
    const members = await this.repo.listParticipants(room.id);
    // The host decides when to move on, and a Web seat is a human: neither is waited for.
    const counted = countedForReady(room, members);
    if (counted.length === 0) return;
    const ready = await this.readySet(room);
    if (!counted.every((m) => ready.has(m.id))) return;
    // Not while someone's reported progress says the work is unfinished or outdated: asked again
    // when that member posts (design 8.8).
    const current = (await this.repo.listBoard(room.id, [CONTRACT_KEY]))[0]?.version ?? null;
    if (heldMembers(room, members, current).size > 0) return;
    await this.repo.updateRoom(room.id, {
      settings: { ...room.settings, readyAnnouncedFor: room.stageStartedSeq },
    });
    room.settings = { ...room.settings, readyAnnouncedFor: room.stageStartedSeq };
    const next = nextStage(room.type, room.stage);
    const host = members.find((m) => m.id === room.hostParticipantId);
    const who =
      !host || isWebSeat(host) || host.status === 'left'
        ? 'A human can advance the stage in the Web UI'
        : 'The host may call stage_set';
    await this.thread.systemLocked(
      room.id,
      `All online participants are ready to finish stage "${room.stage}".` +
        (beforeDevelopment(room) && protocolOf(room) >= 2
          ? ' Review the plan before coordinating the next stage. Ready is not permission to code: each seat must ask its own local user.'
          : next
            ? ` ${who} with stage "${next}". A stage change never authorizes edits.`
            : ''),
      { broadcast: true },
    );
  }

  /** Members that posted ready=true this stage. */
  private async readySet(room: Room): Promise<Set<string>> {
    return this.repo.readyParticipants(room.id, room.stageStartedSeq);
  }

  /** Lifts a pause after a human steps in (keeps the stage). Call under the room lock. */
  async resumeLocked(room: Room): Promise<void> {
    if (room.status !== 'paused') return;
    const settings = { ...(room.settings as StageSettings) };
    delete settings.pauseReason;
    delete settings.pauseKind;
    room.status = 'open';
    room.budgetStartSeq = await this.repo.currentSeq(room.id);
    await this.repo.updateRoom(room.id, {
      status: 'open',
      budgetStartSeq: room.budgetStartSeq,
      settings: settings as Record<string, unknown>,
    });
  }

  /**
   * Pauses open rooms without messages for the idle period, or for the longer human-wait period
   * while a question waits for a human (design 8.4, 9.2). Returns the paused room ids.
   */
  async pauseIdleRooms(): Promise<string[]> {
    const now = this.clock.now();
    const cutoff = now - this.idlePauseMs;
    const paused: string[] = [];
    for (const room of await this.repo.listRooms(['open'])) {
      if (room.lastMessageAt >= cutoff) continue;
      await this.thread.lock(room.id, async () => {
        const fresh = await this.repo.findRoom(room.id);
        if (fresh?.status !== 'open' || fresh.lastMessageAt >= cutoff) return;
        const forHumans = await this.questions.waitingOnHumans(fresh.id);
        let reason = `no new messages for ${formatDuration(this.idlePauseMs)}`;
        if (forHumans.length > 0) {
          if (fresh.lastMessageAt >= now - this.humanWaitMs) return;
          reason =
            `no new messages for ${formatDuration(this.humanWaitMs)} while waiting for a human ` +
            `to answer ${describeHumanWait(forHumans)}`;
        }
        await this.pauseLocked(fresh, reason, 'idle');
        paused.push(room.id);
      });
    }
    return paused;
  }

  async memberStatus(room: Room, members: Participant[]): Promise<MemberStatusView[]> {
    const ready = await this.readySet(room);
    return members
      .filter((m) => m.status !== 'left')
      .map((m) => ({
        ...toMemberStatus(
          m,
          this.access.activity(m),
          this.access.presence(m),
          this.access.listener(m),
          approvalView(room, m),
        ),
        ready: ready.has(m.id),
      }));
  }

  /** Offline members with the questions they still owe; they block moving forward. */
  async absentMembers(room: Room): Promise<AbsentMemberView[]> {
    const members = await this.repo.listParticipants(room.id);
    const present = members.filter((m) => m.status === 'online' || m.status === 'waiting');
    const offline = members.filter(
      (m) =>
        m.status === 'offline' &&
        // A Web seat is a human, not an absent agent (design 9.2).
        !isWebSeat(m) &&
        // Replaced by a present member of the same role and checkout, e.g. after a restart.
        !present.some((p) => p.role === m.role && sameRepo(p.repo, m.repo)),
    );
    if (offline.length === 0) return [];
    const pending = await this.questions.pending(room.id);
    return offline.map((m) => ({
      participant_id: m.id,
      display_name: m.displayName,
      role: m.role,
      last_seen_at: new Date(m.lastSeenAt).toISOString(),
      pending_question_seqs: pending.filter((q) => owes(q, m)).map((q) => q.message.seq),
    }));
  }

  pauseReason(room: Room): string | undefined {
    return (room.settings as StageSettings).pauseReason;
  }

  /** Why a paused room is paused; undefined when it is not paused. */
  pauseKind(room: Room): PauseKind | undefined {
    return room.status === 'paused' ? (room.settings as StageSettings).pauseKind : undefined;
  }

  /**
   * Paused only because nobody spoke for a while: members keep waiting in it, and the first
   * message lifts the pause (design 8.4).
   */
  isIdlePaused(room: Room): boolean {
    return this.pauseKind(room) === 'idle';
  }

  /** Lifts an idle pause because an agent speaks. Call under the room lock. */
  async liftIdlePauseLocked(room: Room, who: string): Promise<boolean> {
    if (!this.isIdlePaused(room)) return false;
    await this.resumeLocked(room);
    room.status = 'open';
    // A plain notice: the message that follows wakes the others, and the speaker's own context
    // must not turn stale because of it.
    await this.thread.systemLocked(room.id, `Room resumed: ${who} spoke.`);
    return true;
  }

  /**
   * A member coming back lifts a pause caused only by silence, e.g. after developing during the
   * integrate stage. Budget and human pauses still need a human or the host (design 8.4).
   */
  async resumeIdleOnReturn(roomId: string, who: string): Promise<boolean> {
    return this.thread.lock(roomId, async () => {
      const room = await this.repo.findRoom(roomId);
      if (room?.status !== 'paused' || (room.settings as StageSettings).pauseKind !== 'idle') {
        return false;
      }
      await this.resumeLocked(room);
      await this.thread.systemLocked(roomId, `Room resumed: ${who} is back.`, {
        broadcast: true,
      });
      return true;
    });
  }

  /** BOARD_INCOMPLETE when moving to or past the verification stage without a test document. */
  private async assertTestPlan(room: Room, stage: Stage, order: readonly Stage[]): Promise<void> {
    const missing = await this.missingTestPlan(room, stage, order);
    if (missing.length === 0) return;
    throw new AppError(
      'BOARD_INCOMPLETE',
      `Write the test document in board section "test_plan" before moving to "${stage}": scope, ` +
        'environment, and test cases per side plus integration cases (preconditions, steps, ' +
        'expected result). The room needs one even when no qa member joined: the qa member drafts ' +
        'it, otherwise the host does and each side adds its cases.',
      { missing },
    );
  }

  /** Required sections still empty when moving to `stage`; none before the verification stage. */
  private async missingTestPlan(room: Room, stage: Stage, order: readonly Stage[]) {
    const verification = verificationStage(room.type);
    if (!verification || order.indexOf(stage) < order.indexOf(verification)) return [];
    const sections = await this.repo.listBoard(room.id, [...REQUIRED_BEFORE_VERIFICATION]);
    const present = new Set(sections.filter((s) => s.content.trim()).map((s) => s.key));
    return REQUIRED_BEFORE_VERIFICATION.filter((k) => !present.has(k));
  }

  private async pauseLocked(room: Room, reason: string, kind: PauseKind): Promise<void> {
    if (kind !== 'idle') await this.access.approvals.invalidate(room.id);
    await this.repo.updateRoom(room.id, {
      status: 'paused',
      settings: { ...room.settings, pauseReason: reason, pauseKind: kind },
    });
    room.status = 'paused';
    await this.thread.systemLocked(
      room.id,
      kind === 'idle'
        ? `Room paused: ${reason}. Agents: do not stop; keep calling msg_wait ` +
            '(only_when_mentioned: true is fine). The room resumes as soon as anyone posts or joins.'
        : `Room paused: ${reason}. Agents: stop looping and report to your local user, but do not ` +
            'call room_leave. A human (or the host via stage_set) can resume the room; then call ' +
            'room_join again with your participant_id and continue.',
      { broadcast: true },
    );
  }
}

/** "seq 4 (product), seq 9 (product, ui)" for messages and pause reasons. */
export function describeHumanWait(questions: PendingQuestion[]): string {
  const list = questions
    .slice(0, 5)
    .map((q) => `seq ${q.message.seq} (${q.waitingOnHumans.join(', ')})`)
    .join(', ');
  return questions.length > 5 ? `${list} and more` : list;
}

/** A non-host member may only move the room back, with a reason, a few times per room (design 8.3). */
function assertMemberRollback(
  room: Room,
  previous: Stage,
  stage: Stage,
  order: readonly Stage[],
  reason: string | undefined,
  settings: StageSettings,
): void {
  if (order.indexOf(stage) >= order.indexOf(previous)) {
    throw new AppError(
      'FORBIDDEN',
      'Only the host (or a human) may move the stage forward or keep it. Members may only move it back ' +
        'to an earlier stage, with a reason.',
    );
  }
  if (room.status === 'paused') {
    throw new AppError(
      'ROOM_PAUSED',
      'The room is paused; a human or the host resumes it. Stop and report to your local user.',
    );
  }
  if (!reason) {
    throw new AppError(
      'INVALID_ARGUMENT',
      'Moving the room back needs a reason: say what problem you found and what must be discussed again.',
    );
  }
  const used = settings.memberRollbacks ?? 0;
  if (used >= MEMBER_ROLLBACK_LIMIT) {
    throw new AppError(
      'LIMIT_REACHED',
      `Members already moved this room back ${used} times. Raise the problem as an "objection" ` +
        'mentioning the host instead; the host or a human decides.',
      { limit: MEMBER_ROLLBACK_LIMIT, used },
    );
  }
}

function absentError(absent: AbsentMemberView[]): AppError {
  const who = absent
    .map((m) => {
      const owed = m.pending_question_seqs.length
        ? `, still owes answers to seq ${m.pending_question_seqs.join(', ')}`
        : '';
      return `${m.display_name} (${m.role}${owed})`;
    })
    .join('; ');
  return new AppError(
    'MEMBERS_OFFLINE',
    `Offline: ${who}. Moving on would leave them out. Wait for them or ask a human; or record ` +
      'their open items in open_questions and retry with allow_absent=true.',
    { offline: absent },
  );
}
