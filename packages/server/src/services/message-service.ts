import type {
  HumanPostInput,
  ListResult,
  MsgListInput,
  MsgPostInput,
  MsgWaitInput,
  PostResult,
  WaitResult,
} from '@agentcowork/shared';
import { flattenStrings, singleLineOr } from '../security/untrusted.js';
import { AppError } from '../domain/errors.js';
import {
  isNotice,
  removedNotice,
  mentions,
  normalizeMentions,
  type Message,
  type Participant,
  type Principal,
} from '../domain/models.js';
import { contentChars, type ContextMeter } from './context-meter.js';
import type { NextActions } from './next-action.js';
import { redact, redactionWarning } from '../security/redact.js';
import type { Clock, Repository } from './ports.js';
import type { ReplyTokens } from './reply-tokens.js';
import type { Access } from './access.js';
import type { Questions } from './questions.js';
import { ROOM_RULES, RULES_VERSION } from './rules.js';
import { skillUpdate } from './skill-update.js';
import type { StageService } from './stage-service.js';
import type { Thread } from './thread.js';
import { RESTART_ADVICE } from './lifecycle.js';
import type { WaitCoordinator } from './wait-coordinator.js';
import {
  joinHints,
  ROTATE_HINT,
  RESTART_NEXT_ACTION,
  RULES_CHANGED_HINT,
  waitHint,
} from './message-hints.js';
import { PostNotices } from './message-notices.js';
import { DevelopmentService } from './development-service.js';
import { SyncConflicts, type SyncConflictCode } from './sync-conflicts.js';
import type { ReplyToken, Room } from '../domain/models.js';
import {
  ANTIGRAVITY_WAIT_CAP_SECONDS,
  BATCH_LIMIT,
  clientWaitCapSeconds,
  CURSOR_WAIT_CAP_SECONDS,
  DEFAULT_BATCH_MAX_CHARS,
  MessageReader,
} from './message-reader.js';

// Kept importable from here: transports and tests read these constants and helpers.
export {
  ANTIGRAVITY_WAIT_CAP_SECONDS,
  BATCH_LIMIT,
  clientWaitCapSeconds,
  CURSOR_WAIT_CAP_SECONDS,
  DEFAULT_BATCH_MAX_CHARS,
};

export interface WaitOptions {
  signal?: AbortSignal;
  onHeartbeat?: (elapsedMs: number) => void;
}

export class MessageService {
  constructor(
    private readonly repo: Repository,
    private readonly access: Access,
    private readonly stages: StageService,
    private readonly thread: Thread,
    private readonly tokens: ReplyTokens,
    private readonly waits: WaitCoordinator,
    private readonly questions: Questions,
    private readonly waitMaxSeconds: number,
    private readonly clock: Clock,
    private readonly nextActions: NextActions,
    private readonly meter: ContextMeter,
    msgBatchMaxChars = DEFAULT_BATCH_MAX_CHARS,
    private readonly skillVersion?: string,
  ) {
    this.reader = new MessageReader(repo, tokens, msgBatchMaxChars);
    this.notices = new PostNotices(repo, access, stages, clock);
    this.development = new DevelopmentService(repo, clock);
    this.conflicts = new SyncConflicts(clock);
  }

  private readonly reader: MessageReader;
  /** Consecutive strict-sync failures per member: retry pacing and diagnostics (design 8.2). */
  readonly conflicts: SyncConflicts;
  private readonly notices: PostNotices;
  private readonly development: DevelopmentService;
  /** Latest skill version each participant was told about in this hub run (bounded by members). */
  private readonly skillNoticesSent = new Map<string, string>();

  async wait(
    principal: Principal,
    input: MsgWaitInput,
    opts: WaitOptions = {},
  ): Promise<WaitResult> {
    const { room, participant } = await this.access.requireParticipant(
      principal,
      input.room,
      input.participant_id,
      { enteringWait: true },
    );
    // Notices (joins, board updates) only wake the host, which waits for members to arrive.
    const isHost = room.hostParticipantId === participant.id;
    const wakes = (m: Message) =>
      m.participantId !== participant.id &&
      // A notice addressed to this member (e.g. "you were removed") wakes it too.
      (input.guard_token !== undefined ||
        isHost ||
        !isNotice(m) ||
        m.mentions.includes(participant.id)) &&
      (input.guard_token !== undefined ||
        !input.only_when_mentioned ||
        m.senderType === 'human' ||
        mentions(m, participant));
    // Also by the client named at room_join: a session resumed after a hub restart has no
    // handshake clientInfo for the transport to cap by (design 9).
    const timeoutSeconds = Math.min(
      input.timeout_seconds ?? this.waitMaxSeconds,
      this.waitMaxSeconds,
      clientWaitCapSeconds(participant.client?.name) ?? Infinity,
      clientWaitCapSeconds(participant.client?.mcp_client?.name) ?? Infinity,
    );
    // A cursor past the end would skip the next messages; treat it as "up to now".
    const afterSeq = Math.min(input.after_seq, await this.repo.currentSeq(room.id));

    // Register first, then read the backlog: nothing can arrive unnoticed in between.
    const handle = this.waits.register({
      roomId: room.id,
      waiterId: participant.id,
      matches: wakes,
      timeoutMs: timeoutSeconds * 1000,
      ...opts,
    });
    // A valid wait: it ends "waiting for the user" and any listening gap, and is the latest one.
    const ticket = this.access.waitEntered(participant);
    let batch: Awaited<ReturnType<typeof this.reader.readAfter>>;
    let timedOut = false;
    let restarting = false;
    let aborted = false;
    try {
      batch = await this.reader.readAfter(room.id, afterSeq);
      // A closed room, or one paused by a human or the budget, returns at once so agents stop
      // polling it. A room paused only for silence keeps its members waiting (design 8.4).
      const waitable = room.status === 'open' || this.stages.isIdlePaused(room);
      // More backlog than one page: hand this page over now rather than sleeping on the rest.
      if (waitable && !batch.hasMore && !batch.messages.some(wakes)) {
        this.access.beginWait(participant.id);
        try {
          await this.access.setStatus(participant, 'waiting');
          const outcome = await handle.promise;
          aborted = outcome === 'aborted';
          restarting = outcome === 'restart';
          timedOut = outcome === 'timeout' || restarting;
          // A cancelled wait delivers nothing: the client never sees what a read here would mark.
          if (!aborted) batch = await this.reader.readAfter(room.id, afterSeq);
        } finally {
          this.access.endWait(participant.id);
        }
      }
    } finally {
      handle.cancel();
      aborted ||= opts.signal?.aborted === true;
      const fresh = await this.repo.findParticipant(participant.id);
      if (fresh && fresh.status !== 'left') {
        // The result is handed back now and the agent works on it locally from here, so the
        // offline clock starts at the end of the wait, not its start (design 9.1). A cancelled
        // wait hands nothing over: it must not count as client activity (design 9.1.1).
        const idle = fresh.status === 'waiting' && !this.access.isWaiting(participant.id);
        await this.access.setStatus(fresh, idle ? 'online' : fresh.status, {
          touch: !aborted && fresh.status !== 'offline',
          waitEnd: true,
        });
        this.access.waitSettled(fresh);
        if (aborted && fresh.status !== 'offline' && opts.signal?.reason !== 'handoff')
          this.access.waitCancelled(fresh, ticket);
      }
    }

    if (aborted) return this.abortedResult(room.id, participant, afterSeq);

    const others = batch.messages.filter((m) => m.participantId !== participant.id);
    const members = await this.repo.listParticipants(room.id);
    const freshRoom = (await this.repo.findRoom(room.id)) ?? room;
    const self = members.find((m) => m.id === participant.id);
    // A hub update changed the rules since this member was given them: send the new ones once.
    const rulesChanged =
      self !== undefined && self.status !== 'left' && self.rulesVersion !== RULES_VERSION;
    if (rulesChanged) await this.repo.updateParticipant(self.id, { rulesVersion: RULES_VERSION });
    // Questions this member still owes: listed in every result until answered (design 9.2).
    const owedSeqs =
      self && self.status !== 'left' ? (await this.questions.owedBy(self)).map((m) => m.seq) : [];
    // Only looked up when the wait ran dry, which is when an agent might give up (design 9.2).
    const forHumans =
      timedOut && others.length === 0 && freshRoom.status === 'open'
        ? await this.questions.waitingOnHumans(room.id)
        : [];
    // What this wait hands over counts toward the member's context (design 12.5).
    this.meter.add(participant.id, contentChars(others));
    const memberStatus = await this.stages.memberStatus(freshRoom, members);
    const nextAction = await this.nextActions.forMember(freshRoom, self ?? participant, members, {
      owedSeqs,
      ready: new Set(memberStatus.filter((m) => m.ready).map((m) => m.participant_id)),
    });
    // Nothing to read and nothing to do: the member should be back within seconds (design 9.1).
    if (others.length === 0 && nextAction.do === 'wait' && !restarting) {
      if (self && self.status !== 'left' && self.status !== 'offline') {
        this.access.waitEmpty(self, ticket);
        const mine = memberStatus.find((m) => m.participant_id === self.id);
        const presence = this.access.presence(self);
        if (mine && presence) mine.presence = presence;
      }
    }
    return {
      messages: this.reader.views(others, members),
      has_more: batch.hasMore,
      timed_out: timedOut && !others.some(wakes),
      ...(restarting ? { hub_restarting: true } : {}),
      sync: await this.tokens.issue(participant, batch.seenSeq),
      stage: freshRoom.stage,
      room_status: freshRoom.status,
      ...(freshRoom.status === 'paused'
        ? { pause_kind: this.stages.pauseKind(freshRoom) ?? 'human' }
        : {}),
      members_status: memberStatus,
      server_time: new Date(this.clock.now()).toISOString(),
      // Removed while waiting: say so before anything else (design 8.5).
      hint:
        (self && removedNotice(self)) ??
        joinHints(
          nextAction.do === 'rotate' ? ROTATE_HINT : undefined,
          restarting && freshRoom.status === 'open' ? RESTART_ADVICE : undefined,
          rulesChanged ? RULES_CHANGED_HINT : undefined,
          waitHint(this.stages, freshRoom, participant, others, batch, timedOut, forHumans),
          others.length === 0
            ? this.notices.hostAwayHint(freshRoom, members, participant.id)
            : undefined,
          owedSeqs.length
            ? `You still owe answers to seq ${owedSeqs.join(', ')}. A question counts as answered ` +
                'only by a reply with reply_to_seq set to its seq, or one citing "seq N" in the text.'
            : undefined,
        ),
      ...(rulesChanged ? { rules: ROOM_RULES, rules_version: RULES_VERSION } : {}),
      ...(self && !input.guard_token ? this.skillNoticeOnce(self) : {}),
      ...(owedSeqs.length ? { owed_question_seqs: owedSeqs } : {}),
      // A restart is only a longer timeout: wait again, whatever the stage would have said.
      next_action:
        restarting && nextAction.do === 'wait'
          ? { do: 'wait', why: RESTART_NEXT_ACTION }
          : nextAction,
    };
  }

  /**
   * Result for a msg_wait the client cancelled. The transport drops it, so nothing may count as
   * delivered: no rules marked sent, no meter, no token or lastSeenSeq advance, no skill notice.
   */
  private async abortedResult(
    roomId: string,
    participant: Participant,
    afterSeq: number,
  ): Promise<WaitResult> {
    const room = (await this.repo.findRoom(roomId)) ?? (await this.access.requireRoom(roomId));
    const members = await this.repo.listParticipants(roomId);
    const self = members.find((m) => m.id === participant.id) ?? participant;
    return {
      messages: [],
      has_more: false,
      timed_out: false,
      // Not a real token: nothing was issued, so nothing can be redeemed.
      sync: { current_seq: afterSeq, reply_token: '' },
      stage: room.stage,
      room_status: room.status,
      members_status: await this.stages.memberStatus(room, members),
      server_time: new Date(this.clock.now()).toISOString(),
      next_action: await this.nextActions.forMember(room, self, members, { owedSeqs: [] }),
    };
  }

  /** skill_update for an outdated member, at most once per member and version in this hub run. */
  private skillNoticeOnce(p: Participant): Pick<WaitResult, 'skill_update'> {
    const notice = skillUpdate(p.client, this.skillVersion);
    if (!notice.skill_update) return {};
    if (this.skillNoticesSent.get(p.id) === notice.skill_update.latest) return {};
    this.skillNoticesSent.set(p.id, notice.skill_update.latest);
    return notice;
  }

  async post(principal: Principal, input: MsgPostInput, driver?: string): Promise<PostResult> {
    const ctx = await this.access.requireParticipant(principal, input.room, input.participant_id);
    const { participant } = ctx;

    return this.thread.lock(ctx.room.id, async () => {
      const room = (await this.repo.findRoom(ctx.room.id)) ?? ctx.room;
      // Re-check under the lock: a concurrent room_leave may have run since requireParticipant.
      const current = await this.repo.findParticipant(participant.id);
      if (!current || current.status === 'left') {
        throw new AppError(
          'NOT_A_PARTICIPANT',
          (current && removedNotice(current)) ?? 'You have left this room; call room_join again',
        );
      }
      if (input.kind === 'decision' && room.hostParticipantId !== participant.id) {
        throw new AppError('FORBIDDEN', 'Only the host (or a human) may post kind=decision');
      }
      if (input.away && (input.kind !== 'chat' || input.ready !== undefined || input.development)) {
        throw new AppError(
          'INVALID_ARGUMENT',
          'away is only valid with kind "chat" and without ready or development; post the ' +
            'progress or question first, then announce that you are waiting for your local user',
        );
      }
      // Checked before redeeming, so a refused post does not burn the token. A pause that only
      // silence caused is lifted by this post once it is accepted (design 8.4), not before.
      if (!this.stages.isIdlePaused(room)) this.stages.assertCanSpeak(room);
      // Invalid progress refuses the whole post before anything is redeemed, recorded or resumed.
      const progress = input.development
        ? await this.development.validate(room, current, input.development)
        : undefined;

      const approval = await this.access.approvals.prepare(room, current, input, driver);
      // A delayed reply must not cross a removal, handback or another development round.
      if (
        current.listenerLease?.generation !== participant.listenerLease?.generation ||
        current.listenerLease?.state !== participant.listenerLease?.state
      )
        throw new AppError('FORBIDDEN', 'Listener changed. Refresh your seat before posting.');
      const token = await this.tokens.redeem(current, input.reply_token);
      const currentSeq = await this.repo.currentSeq(room.id);
      // Recovery never starts past what the hub knows this member was shown: the client's
      // expected_last_seq alone proves nothing, and a token must not skip unseen messages.
      const trusted = Math.min(
        input.expected_last_seq,
        current.lastSeenSeq,
        token?.issuedAtSeq ?? Infinity,
        currentSeq,
      );
      if (input.expected_last_seq > currentSeq) {
        // Hand back what the caller provably missed, never a token that skips it (design 8.2).
        throw await this.syncConflict(
          'INVALID_ARGUMENT',
          `expected_last_seq ${input.expected_last_seq} is ahead of the room (current ${currentSeq})`,
          room,
          participant,
          trusted,
        );
      }
      if (input.reply_to_seq !== undefined && input.reply_to_seq > currentSeq) {
        throw new AppError('INVALID_ARGUMENT', `reply_to_seq ${input.reply_to_seq} does not exist`);
      }
      if (!token) {
        throw await this.syncConflict(
          'TOKEN_INVALID',
          'reply_token is invalid, expired or already used. Read missed_messages and retry with the new sync.',
          room,
          participant,
          trusted,
        );
      }
      // The token proves what the caller was actually shown, so never trust a cursor past it.
      // Messages you posted yourself never make your context stale, nor do notices (joins,
      // board updates) which are not new context worth a rewrite (design 8.2). The whole range
      // is checked, not just the first page.
      if (await this.reader.hasNewContext(room.id, trusted, participant.id)) {
        throw await this.syncConflict(
          'STALE_CONTEXT',
          'New messages arrived since your last sync. Read missed_messages; resend unchanged with the new sync unless they change your post.',
          room,
          participant,
          trusted,
          token,
        );
      }
      // Validation is done: only now may this post lift a pause that silence caused (design 8.4).
      await this.stages.liftIdlePauseLocked(room, current.displayName);

      const { text, kinds } = redact(input.content);
      // The progress is saved in the same transaction as the message (design 8.8).
      const message = await this.thread.appendLocked(
        {
          roomId: room.id,
          senderType: 'agent',
          participantId: participant.id,
          userId: principal.userId,
          senderName: null,
          senderRole: null,
          kind: input.kind,
          content: text,
          mentions: normalizeMentions(input.mentions ?? []),
          replyToSeq: input.reply_to_seq ?? null,
          evidence: flattenStrings(input.evidence ?? []).filter((e) => e.path),
          ready: input.ready ?? false,
        },
        progress?.progress,
        approval?.record,
      );
      this.conflicts.succeeded(participant.id);
      if (approval) current.approval = approval.record;
      if (progress) current.development = progress.progress;
      // Accepted: a normal post ends "waiting for the user", an away post (re)starts it. A refused
      // post never got here, so it leaves the earlier state alone.
      if (input.away) this.access.markAway(current);
      else this.access.clearAway(current);
      await this.stages.afterAgentPost(room, message);
      const owed = await this.questions.owedBy(current);
      const notice = [
        await this.notices.offlineNotice(room.id, message, participant.id),
        await this.notices.owedNotice(current, owed),
        progress?.notice,
        kinds.length ? redactionWarning(input.content, text) : undefined,
      ]
        .filter(Boolean)
        .join(' ');
      // Hub messages appended by afterAgentPost are new context: the next sync starts before them.
      return {
        seq: message.seq,
        ...(approval?.token && room.status === 'open' && { approval_token: approval.token }),
        sync: await this.tokens.issue(participant, message.seq),
        ...(kinds.length ? { redacted: kinds } : {}),
        ...(notice ? { notice } : {}),
        // The post may have paused the room (budget) or completed readiness: read it afresh.
        next_action: await this.nextActions.forMember(
          (await this.repo.findRoom(room.id)) ?? room,
          current,
          await this.repo.listParticipants(room.id),
          { owedSeqs: owed.map((m) => m.seq) },
        ),
      };
    });
  }

  /** A strict-sync error with what was missed, a fresh token and the conflict streak (design 8.2). */
  private async syncConflict(
    code: SyncConflictCode,
    message: string,
    room: Room,
    participant: Participant,
    trusted: number,
    token?: ReplyToken,
  ): Promise<AppError> {
    const err = await this.reader.syncError(code, message, room, participant, trusted);
    return this.conflicts.annotate(err, code, participant.id, token);
  }

  /** True while the participant has a msg_wait suspended (it is alive, just listening). */
  isWaiting(participantId: string): boolean {
    return this.access.isWaiting(participantId);
  }

  /** A human speaking from the Web UI: no strict sync, wakes everyone, lifts a pause. */
  async postAsHuman(
    principal: Principal,
    roomRef: string,
    input: HumanPostInput,
  ): Promise<{ seq: number; redacted?: string[] }> {
    const ref = await this.access.requireRoom(roomRef);
    return this.thread.lock(ref.id, async () => {
      const room = (await this.repo.findRoom(ref.id)) ?? ref;
      if (room.status === 'closed' || room.status === 'archived') {
        throw new AppError('ROOM_CLOSED', `Room is ${room.status}`);
      }
      if (input.reply_to_seq !== undefined) {
        if (input.reply_to_seq > (await this.repo.currentSeq(room.id))) {
          throw new AppError(
            'INVALID_ARGUMENT',
            `reply_to_seq ${input.reply_to_seq} does not exist`,
          );
        }
      }
      // Validated: a human speaking now resumes the room.
      await this.stages.resumeLocked(room);
      const { text, kinds } = redact(input.content);
      const message = await this.thread.appendLocked({
        roomId: room.id,
        senderType: 'human',
        participantId: null,
        userId: principal.userId,
        senderName: singleLineOr(input.name, 'Human'),
        senderRole: input.role ?? null,
        kind: input.kind,
        content: text,
        mentions: normalizeMentions(input.mentions ?? []),
        replyToSeq: input.reply_to_seq ?? null,
        evidence: [],
        ready: false,
      });
      return { seq: message.seq, ...(kinds.length ? { redacted: kinds } : {}) };
    });
  }

  async list(input: MsgListInput): Promise<ListResult> {
    const room = await this.access.requireRoom(input.room);
    const limit = input.limit ?? 50;
    const rows = await this.repo.listMessages(room.id, {
      afterSeq: input.after_seq,
      beforeSeq: input.before_seq,
      limit: limit + 1,
    });
    // Ascending reads overflow at the end; "latest before X" reads overflow at the start.
    const hasMore = rows.length > limit;
    const page = !hasMore
      ? rows
      : input.after_seq !== undefined
        ? rows.slice(0, limit)
        : rows.slice(1);
    const members = await this.repo.listParticipants(room.id);
    return { messages: this.reader.views(page, members), has_more: hasMore };
  }
}
