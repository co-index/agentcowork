import { listenerEvidence } from './listener-evidence.js';
import { isDevelopmentStage } from '../domain/development.js';
import { isWebSeat, type Participant, type Room } from '../domain/models.js';
import type { Access } from './access.js';
import {
  Episodes,
  type Episode,
  type IncidentFeedback,
  type IncidentInput,
} from './incident-episode.js';
import type { Clock, Repository } from './ports.js';
import { DiscussionStalls } from './incident-stalls.js';
import { logEvent } from '../infra/log.js';
import type { Questions } from './questions.js';
import { describeConflicts, isFastDiscussion, type SyncConflicts } from './sync-conflicts.js';

export type { IncidentFeedback, IncidentInput, IncidentKind } from './incident-episode.js';

/** Thresholds of the automatic detectors (design 7.3.1). */
export const INCIDENT_THRESHOLDS = {
  /** More than this many connection changes / seat resumes within the window is an anomaly. */
  connectionChanges: 3,
  connectionWindowMs: 10 * 60 * 1000,
  /** This many internal exceptions of one tool in a row. */
  toolExceptions: 3,
  /** This many msg_post sync failures in a row (msg_wait in between is ignored). */
  syncFailures: 3,
  /** The same, when every failure was a busy room (others really posted): normal strict sync. */
  syncFailuresBusy: 5,
  /** A sync failure streak older than this is not "in a row" any more. */
  syncWindowMs: 10 * 60 * 1000,
  /** An owed question and a member that has not been listening for this long. */
  listenerIdleMs: 5 * 60 * 1000,
  /** Open questions owed by present agents and no new message for this long. */
  stallMs: 15 * 60 * 1000,
  /** Open rooms quiet for longer than this are skipped (the idle pause normally pauses them). */
  activeRoomMs: 60 * 60 * 1000,
  /**
   * A member silent for longer than this is simply away (the member list shows it), not a listener
   * that just broke: it is not reported when another member revives the room.
   */
  listenerAbsentMs: 24 * 60 * 60 * 1000,
} as const;

const SYNC_CODES = new Set(['STALE_CONTEXT', 'TOKEN_INVALID']);
const MAX_MEMBERS = 2000;
const MAX_TOOLS_PER_MEMBER = 16;
const MAX_CONN_EVENTS = 8;
const MAX_DIAGNOSTIC_IDS = 1024;
const STATE_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_SWEEP_ROOMS = 100;
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const CODE_NAME = /^[A-Za-z0-9_]{1,40}$/;

interface ToolRun {
  count: number;
  ep?: Episode;
}

interface MemberState {
  touched: number;
  conn?: string;
  /** The connection change just counted may be followed by its own resuming room_join. */
  absorbResume: boolean;
  connEvents: number[];
  lastConnEventAt: number;
  okSinceConnEvent: boolean;
  connEp?: Episode;
  tools: Map<string, ToolRun>;
  syncFails: number;
  syncLastAt: number;
  syncEp?: Episode;
}

/** A present member that owes an answer and is not listening: when it started, and its event. */
interface Watcher {
  roomId: string;
  since?: number;
  /** The member's lastSeenAt at the previous sweep. */
  seenAt?: number;
  ep?: Episode;
}

/**
 * Automatic anomaly detectors of the Hub (design 7.3.1). They only raise "to analyse" leads through
 * the feedback service; nothing here may change a tool result, member presence or room progress, so
 * every public method swallows its own errors. State is in memory, bounded, and lost on restart
 * (a restart is not an anomaly: counting starts afresh).
 */
export class IncidentMonitor {
  private readonly states = new Map<string, MemberState>();
  private readonly stalls: DiscussionStalls;
  private sweepOffset = 0;
  private readonly watchers = new Map<string, Watcher>();
  private readonly usedDiagnostics = new Set<string>();
  private readonly episodes: Episodes;
  private sweeping = false;
  private readonly atBoot: Map<string, 'offline' | 'waiting'>;

  constructor(
    private readonly repo: Repository,
    private readonly access: Access,
    private readonly questions: Questions,
    feedback: IncidentFeedback,
    private readonly clock: Clock,
    /** Optional: describes a sync conflict streak in the automatic feedback detail. */
    private readonly conflicts?: Pick<SyncConflicts, 'last'>,
  ) {
    this.atBoot = repo.bootSeats();
    this.episodes = new Episodes(feedback, clock);
    this.stalls = new DiscussionStalls(this.episodes, INCIDENT_THRESHOLDS.stallMs);
  }

  /** Called after a tool call bound to a seat. Cheap on the normal path: no database access. */
  async observe(input: {
    memberId: string;
    tool: string;
    outcome: string;
    connection: string;
    resumedSeat?: boolean;
    diagnosticId: string;
  }): Promise<void> {
    try {
      const now = this.clock.now();
      if (input.outcome === 'ok') this.atBoot.delete(input.memberId);
      const st = this.touch(input.memberId, now);
      let diagnosticId: string | undefined = this.takeDiagnostic(input.diagnosticId);
      const take = () => {
        const id = diagnosticId;
        diagnosticId = undefined;
        return id;
      };
      const tool = TOOL_NAME.test(input.tool) ? input.tool : undefined;
      const jobs: Promise<void>[] = [];
      jobs.push(this.observeConnection(st, input, now, take));
      if (tool) {
        jobs.push(this.observeTool(st, input.memberId, tool, input.outcome, take));
        if (tool === 'msg_post')
          jobs.push(this.observeSync(st, input.memberId, input.outcome, now, take));
      }
      await Promise.allSettled(jobs);
    } catch {
      logEvent('diagnostic_failed', { job: 'observe' });
    }
  }

  /**
   * Periodic checks that need the database: listener and discussion stall. Once a minute. Candidates
   * come from the open rooms themselves, not from calls seen so far, so members that were present
   * before a Hub restart and never came back are judged too; their clocks start at the first sweep.
   */
  async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const now = this.clock.now();
      this.expire(now);
      await this.recoverConnections(now);
      const open = (await this.repo.listRooms(['open'])).filter(
        (r) => now - r.lastMessageAt <= INCIDENT_THRESHOLDS.activeRoomMs,
      );
      // Rotate the budget: a busy first page must not starve older rooms or reset their clocks.
      const kept = new Set(open.map((room) => room.id));
      const batch = Math.min(MAX_SWEEP_ROOMS, open.length);
      for (let i = 0; i < batch; i++) {
        const room = open[(this.sweepOffset + i) % open.length]!;
        try {
          await this.checkRoom(room, now);
        } catch {
          logEvent('diagnostic_failed', { job: 'check_room' });
        }
      }
      this.sweepOffset = open.length > batch ? (this.sweepOffset + batch) % open.length : 0;
      this.stalls.prune(kept);
      for (const [memberId, w] of [...this.watchers]) {
        if (!kept.has(w.roomId)) this.watchers.delete(memberId);
      }
    } catch {
      logEvent('diagnostic_failed', { job: 'sweep' });
    } finally {
      this.sweeping = false;
    }
  }

  /** A planned change of driver is neither a disconnect nor evidence of recovery. */
  handoff(memberId: string, connection: string): void {
    const state = this.states.get(memberId);
    if (state) {
      state.conn = connection;
      state.absorbResume = false;
    }
  }

  /** A DELETE is not proof of recovery, even if the session had previously been healthy. */
  disconnected(memberId: string): void {
    this.atBoot.delete(memberId);
    const state = this.states.get(memberId);
    if (state) state.okSinceConnEvent = false;
  }

  /** Drops everything remembered about a member that left or was removed. */
  forget(memberId: string): void {
    try {
      this.atBoot.delete(memberId);
      this.states.delete(memberId);
      this.watchers.delete(memberId);
    } catch {
      // ignore
    }
  }

  // --- observe -------------------------------------------------------------------------------

  private async observeConnection(
    st: MemberState,
    input: { memberId: string; connection: string; resumedSeat?: boolean; outcome: string },
    now: number,
    take: () => string | undefined,
  ): Promise<void> {
    const previous = st.conn;
    st.conn = input.connection;
    let counted = false;
    if (previous !== undefined && previous !== input.connection) {
      counted = true;
      // The room_join that follows on the new connection is the same signal, not a second one.
      st.absorbResume = !input.resumedSeat;
    } else if (input.resumedSeat) {
      // Resuming the seat again on the same connection is a new signal, except right after a change.
      if (st.absorbResume) st.absorbResume = false;
      else counted = true;
    } else {
      st.absorbResume = false;
    }
    if (counted) {
      st.lastConnEventAt = now;
      st.okSinceConnEvent = false;
      const since = now - INCIDENT_THRESHOLDS.connectionWindowMs;
      st.connEvents = st.connEvents.filter((t) => t > since);
      st.connEvents.push(now);
      if (st.connEvents.length > MAX_CONN_EVENTS) st.connEvents.shift();
      if (st.connEvents.length > INCIDENT_THRESHOLDS.connectionChanges) {
        await this.raise(
          input.memberId,
          st.connEp,
          (ep) => (st.connEp = ep),
          () => (st.connEp = undefined),
          { kind: input.resumedSeat ? 'seat_resume' : 'reconnect', diagnosticId: take() },
        );
      }
      return;
    }
    if (input.outcome === 'ok') {
      st.okSinceConnEvent = true;
      if (st.connEp && now - st.lastConnEventAt >= INCIDENT_THRESHOLDS.connectionWindowMs) {
        await this.episodes.close(st.connEp, () => (st.connEp = undefined));
      }
    }
  }

  private async observeTool(
    st: MemberState,
    memberId: string,
    tool: string,
    outcome: string,
    take: () => string | undefined,
  ): Promise<void> {
    if (outcome !== 'exception') {
      // Any normal answer (ok or a business error) ends a streak of internal exceptions.
      const run = st.tools.get(tool);
      if (!run) return;
      run.count = 0;
      if (run.ep) {
        await this.episodes.close(run.ep, () => {
          run.ep = undefined;
          if (!run.count) st.tools.delete(tool);
        });
      } else st.tools.delete(tool);
      return;
    }
    let run = st.tools.get(tool);
    if (!run) {
      if (st.tools.size >= MAX_TOOLS_PER_MEMBER) {
        for (const [name, r] of st.tools) {
          if (!r.ep) {
            st.tools.delete(name);
            break;
          }
        }
        if (st.tools.size >= MAX_TOOLS_PER_MEMBER) return;
      }
      run = { count: 0 };
      st.tools.set(tool, run);
    }
    run.count++;
    if (run.count < INCIDENT_THRESHOLDS.toolExceptions) return;
    const target = run;
    await this.raise(
      memberId,
      target.ep,
      (ep) => (target.ep = ep),
      () => (target.ep = undefined),
      { kind: 'tool_failure', tool, errorCode: 'INTERNAL', diagnosticId: take() },
    );
  }

  private async observeSync(
    st: MemberState,
    memberId: string,
    outcome: string,
    now: number,
    take: () => string | undefined,
  ): Promise<void> {
    if (!SYNC_CODES.has(outcome)) {
      st.syncFails = 0;
      if (st.syncEp && outcome === 'ok') {
        await this.episodes.close(st.syncEp, () => (st.syncEp = undefined));
      }
      return;
    }
    if (now - st.syncLastAt > INCIDENT_THRESHOLDS.syncWindowMs) st.syncFails = 0;
    st.syncLastAt = now;
    st.syncFails++;
    const last = this.conflicts?.last(memberId);
    const threshold =
      last && isFastDiscussion(last)
        ? INCIDENT_THRESHOLDS.syncFailuresBusy
        : INCIDENT_THRESHOLDS.syncFailures;
    if (st.syncFails < threshold) return;
    await this.raise(
      memberId,
      st.syncEp,
      (ep) => (st.syncEp = ep),
      () => (st.syncEp = undefined),
      {
        kind: 'sync_loop',
        tool: 'msg_post',
        errorCode: outcome,
        diagnosticId: take(),
        ...this.conflictNote(memberId),
      },
    );
  }

  /** How the streak looked, from the message service's own count (counts only, no content). */
  private conflictNote(memberId: string): { note?: string } {
    const last = this.conflicts?.last(memberId);
    return last ? { note: describeConflicts(last) } : {};
  }

  /** Loads the member and its room (the only database access on the observe path, on firing). */
  private async raise(
    memberId: string,
    current: Episode | undefined,
    store: (ep: Episode) => void,
    drop: (ep: Episode) => void,
    input: Omit<IncidentInput, 'member' | 'room'>,
  ): Promise<void> {
    const ep = this.episodes.begin(current, store);
    if (!ep) return;
    try {
      const member = await this.repo.findParticipant(memberId);
      if (!member || member.status === 'left' || isWebSeat(member))
        return this.episodes.abort(ep, drop);
      const room = await this.repo.findRoom(member.roomId);
      // Paused, closed and finished rooms are not anomalies (design 7.3.1).
      if (!room || room.status !== 'open' || room.stage === 'done') {
        return this.episodes.abort(ep, drop);
      }
      const clean: IncidentInput = { ...input, member, room };
      if (clean.errorCode && !CODE_NAME.test(clean.errorCode)) delete clean.errorCode;
      if (clean.diagnosticId === undefined) delete clean.diagnosticId;
      await this.episodes.run(ep, drop, clean);
    } catch {
      logEvent('diagnostic_failed', { job: 'resolve_seat' });
      this.episodes.abort(ep, drop);
    }
  }

  // --- sweep ---------------------------------------------------------------------------------

  /** Connection episodes recover once the seat has been stable for a window and called again. */
  private async recoverConnections(now: number): Promise<void> {
    for (const st of [...this.states.values()]) {
      if (
        st.connEp &&
        st.okSinceConnEvent &&
        now - st.lastConnEventAt >= INCIDENT_THRESHOLDS.connectionWindowMs
      ) {
        await this.episodes.close(st.connEp, () => (st.connEp = undefined));
      }
    }
  }

  private async checkRoom(room: Room, now: number): Promise<void> {
    // Listeners are judged in every stage; only a finished room is skipped.
    const pending =
      room.stage === 'done'
        ? []
        : (await this.questions.pending(room.id)).filter(
            // Only questions that agents owe; one that waits on a human is a person's turn.
            (q) => q.owedBy.length > 0 && q.waitingOnHumans.length === 0,
          );
    if (pending.length === 0) {
      await this.settleRoom(room.id);
      return;
    }
    const members = await this.repo.listParticipants(room.id);
    const owed = new Map<string, number[]>();
    for (const q of pending)
      for (const id of q.owedBy) {
        const seqs = owed.get(id) ?? [];
        seqs.push(q.message.seq);
        owed.set(id, seqs);
      }
    await this.checkListeners(room, members, owed, now);
    // Long stretches of coding in development stages are not a stalled discussion.
    await this.stalls.check(
      room,
      members.filter((m) => this.access.presence(m)?.state !== 'waiting_for_user'),
      isDevelopmentStage(room.type, room.stage) ? [] : pending,
      now,
    );
  }

  /** Nothing is owed any more: every open listener or stall segment of the room recovers. */
  private async settleRoom(roomId: string): Promise<void> {
    for (const [memberId, w] of [...this.watchers]) {
      if (w.roomId !== roomId) continue;
      if (w.ep) await this.episodes.close(w.ep, () => this.watchers.delete(memberId));
      else this.watchers.delete(memberId);
    }
    await this.stalls.settle(roomId);
  }

  private async checkListeners(
    room: Room,
    members: Participant[],
    owed: Map<string, number[]>,
    now: number,
  ): Promise<void> {
    const byId = new Map(members.map((m) => [m.id, m]));
    for (const [memberId, w] of [...this.watchers]) {
      if (w.roomId === room.id && !byId.has(memberId)) this.watchers.delete(memberId);
    }
    for (const m of members) {
      let w = this.watchers.get(m.id);
      if (now - this.access.lastCallAtOf(m) > INCIDENT_THRESHOLDS.listenerAbsentMs) {
        // Long gone: stop watching; an episode already open expires on its own, never "recovered".
        this.watchers.delete(m.id);
        continue;
      }
      // Strictly idle (no call for the idle period) or offline: the session that should listen is
      // gone. A member that is working, or has a msg_wait suspended, is not an anomaly.
      const anomaly =
        owed.has(m.id) &&
        this.access.presence(m)?.state !== 'waiting_for_user' &&
        m.status !== 'left' &&
        !isWebSeat(m) &&
        !this.access.isWaiting(m.id) &&
        (m.status === 'offline' ||
          this.access.activity(m) === 'idle' ||
          this.access.listener(m)?.state === 'interrupted');
      if (!anomaly) {
        if (!w) continue;
        w.since = undefined;
        if (w.ep) await this.episodes.close(w.ep, () => this.watchers.delete(m.id));
        else this.watchers.delete(m.id);
        continue;
      }
      if (!w) {
        if (this.watchers.size >= MAX_MEMBERS) continue;
        w = { roomId: room.id, since: now };
        this.watchers.set(m.id, w);
      }
      w.roomId = room.id;
      // Any call since the last sweep means it was active in between: count from now.
      if (w.seenAt !== undefined && m.lastSeenAt !== w.seenAt) w.since = now;
      w.seenAt = m.lastSeenAt;
      w.since ??= now;
      if (now - w.since < INCIDENT_THRESHOLDS.listenerIdleMs) continue;
      const watch = w;
      await this.episodes.open(
        watch.ep,
        (ep) => (watch.ep = ep),
        () => (watch.ep = undefined),
        {
          kind: 'listener_idle',
          member: m,
          room,
          evidence: listenerEvidence(
            this.access,
            m,
            this.atBoot.get(m.id),
            w.since,
            owed.get(m.id) ?? [],
          ),
        },
      );
    }
  }

  // --- bookkeeping ---------------------------------------------------------------------------

  private touch(memberId: string, now: number): MemberState {
    let st = this.states.get(memberId);
    if (st) this.states.delete(memberId);
    else {
      if (this.states.size >= MAX_MEMBERS) {
        const oldest = this.states.keys().next().value;
        if (oldest !== undefined) this.states.delete(oldest);
      }
      st = {
        touched: now,
        connEvents: [],
        lastConnEventAt: 0,
        okSinceConnEvent: false,
        absorbResume: false,
        tools: new Map(),
        syncFails: 0,
        syncLastAt: 0,
      };
    }
    st.touched = now;
    this.states.set(memberId, st);
    return st;
  }

  /** A diagnostic id names one event only: a second use is dropped, not shared. */
  private takeDiagnostic(id: string): string | undefined {
    if (!id || this.usedDiagnostics.has(id)) return undefined;
    this.usedDiagnostics.add(id);
    if (this.usedDiagnostics.size > MAX_DIAGNOSTIC_IDS) {
      const first = this.usedDiagnostics.values().next().value;
      if (first !== undefined) this.usedDiagnostics.delete(first);
    }
    return id;
  }

  private expire(now: number): void {
    for (const [id, st] of this.states) {
      if (now - st.touched > STATE_TTL_MS) this.states.delete(id);
    }
  }
}
