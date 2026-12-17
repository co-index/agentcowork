import type { MemberActivity, PresenceView } from '@agentcowork/shared';
import { AppError } from '../domain/errors.js';
import {
  isWebSeat,
  removedNotice,
  type Participant,
  type Principal,
  type Room,
} from '../domain/models.js';
import type { Clock, EventBus, Repository } from './ports.js';
import { listenerView } from './listener-handoff.js';
import { DevelopmentApprovals, invalidateActive } from './development-approval.js';
import { PresenceTracker } from './presence.js';

export interface ParticipantContext {
  room: Room;
  participant: Participant;
}

/** Default for AGENTCOWORK_IDLE_AFTER_SECONDS: no wait or request for this long reads as idle. */
export const IDLE_AFTER_MS = 10 * 60 * 1000;
/**
 * Default for AGENTCOWORK_QUIET_IDLE_SECONDS: a member whose empty msg_wait returned should call it
 * again within seconds; silent for this long it reads as idle (its process probably died).
 */
export const QUIET_IDLE_MS = 2 * 60 * 1000;

/** Resolves rooms and the caller's participants; tracks presence. Shared by all services. */
export class Access {
  /** Suspended msg_wait calls per participant: the only proof an agent is listening right now. */
  private readonly waits = new Map<string, number>();
  /** Participants already announced as idle, so the janitor publishes each change once. */
  private readonly announcedIdle = new Set<string>();
  /** When an empty msg_wait (next_action wait) returned to each participant; cleared by any call. */
  private readonly quietSince = new Map<string, number>();
  /** In-process listening detail and the "waiting for the local user" flag (design 9.1.1). */
  private readonly lastCall = new Map<string, number>();
  readonly approvals: DevelopmentApprovals;
  private readonly presenceTracker: PresenceTracker;
  /** When the MCP session of a member was closed (DELETE), apart from its last active call. */
  private readonly closedAt = new Map<string, number>();

  constructor(
    private readonly repo: Repository,
    private readonly bus: EventBus,
    private readonly clock: Clock,
    private readonly idleAfterMs = IDLE_AFTER_MS,
    private readonly quietIdleMs = QUIET_IDLE_MS,
  ) {
    this.approvals = new DevelopmentApprovals(repo);
    this.presenceTracker = new PresenceTracker(clock);
  }

  private publishChange(p: { id: string; roomId: string }): void {
    this.bus.publish({ type: 'participant.updated', roomId: p.roomId, participantId: p.id });
  }

  /**
   * A valid msg_wait starts: clears the away flag and any reason, so the Web sees it listening or
   * working again at once. Returns the ticket that later results of this wait must present.
   */
  waitEntered(p: Participant): number {
    const { ticket, changed } = this.presenceTracker.begin(p.id);
    this.closedAt.delete(p.id);
    if (changed) this.publishChange(p);
    return ticket;
  }

  /** A wait ended, whatever the outcome. */
  waitSettled(p: Participant): void {
    this.presenceTracker.settled(p.id);
  }

  /** An empty wait returned: renewing, unless a newer wait or a real suspended wait exists. */
  waitEmpty(p: Participant, ticket: number): void {
    if (this.isWaiting(p.id) || !this.presenceTracker.empty(p.id, ticket)) return;
    this.markQuiet(p.id);
    this.publishChange(p);
  }

  /** A wait was cancelled: interrupted, unless another wait of the member is still suspended. */
  waitCancelled(p: Participant, ticket: number): void {
    if (this.isWaiting(p.id)) return;
    // Nothing follows a cancel until the client calls again: read as idle after the quick window.
    if (!this.presenceTracker.cancelled(p.id, ticket)) return;
    this.markQuiet(p.id);
    this.publishChange(p);
  }

  /** The member announced it stops to wait for its local user (after a valid post). */
  markAway(p: Participant): void {
    this.presenceTracker.setAway(p.id);
    this.publishChange(p);
  }

  /** A normal post, a rejoin or leaving ends the waiting-for-user state. */
  clearAway(p: { id: string; roomId: string }): void {
    if (this.presenceTracker.clearAway(p.id)) this.publishChange(p);
  }

  /** Why the agent is not listening, when known; undefined while a wait is really suspended. */
  presence(p: Participant): PresenceView | undefined {
    if ((p.status !== 'online' && p.status !== 'waiting') || isWebSeat(p)) return undefined;
    if (this.isWaiting(p.id)) return undefined;
    return this.presenceTracker.view(p.id);
  }

  /** How long the member has been waiting for its local user; undefined unless it is. */
  awayForMs(p: Participant): number | undefined {
    return this.presence(p)?.state === 'waiting_for_user'
      ? this.presenceTracker.awayForMs(p.id)
      : undefined;
  }

  listener(p: Participant) {
    return listenerView(p, this, this.clock.now());
  }

  lastCallAt(id: string): number | undefined {
    return this.lastCall.get(id);
  }

  lastCallAtOf(p: Participant): number {
    return this.lastCall.get(p.id) ?? p.lastSeenAt;
  }

  /** When the member's session was closed, if this hub run saw it. */
  closedAtOf(participantId: string): number | undefined {
    return this.closedAt.get(participantId);
  }

  lastWaitAtOf(participantId: string): number | undefined {
    return this.presenceTracker.lastWaitAt(participantId);
  }

  beginWait(participantId: string): void {
    this.quietSince.delete(participantId);
    this.waits.set(participantId, (this.waits.get(participantId) ?? 0) + 1);
  }

  endWait(participantId: string): void {
    const left = (this.waits.get(participantId) ?? 1) - 1;
    if (left > 0) this.waits.set(participantId, left);
    else this.waits.delete(participantId);
  }

  /**
   * A msg_wait just returned nothing for this member and told it to wait again: if no call follows
   * within quietIdleMs it reads as idle. Any later call clears it.
   */
  markQuiet(participantId: string): void {
    this.quietSince.set(participantId, this.clock.now());
  }

  private isQuietIdle(participantId: string): boolean {
    const since = this.quietSince.get(participantId);
    return since !== undefined && this.clock.now() - since >= this.quietIdleMs;
  }

  /** Drops the in-memory presence state of a member that left or was removed. */
  forget(participantId: string): void {
    this.approvals.bind(participantId);
    this.announcedIdle.delete(participantId);
    this.quietSince.delete(participantId);
    this.presenceTracker.clear(participantId);
    this.closedAt.delete(participantId);
    this.lastCall.delete(participantId);
  }

  /**
   * Any call of the MCP session that drives these members counts as activity, e.g. a host reading
   * msg_list or board_get for a while must not read idle. With `roomRef`, only members of that room.
   */
  async touchDriven(
    principal: Principal,
    participantIds: Iterable<string>,
    roomRef?: string,
  ): Promise<void> {
    const room = roomRef ? await this.repo.findRoom(roomRef) : undefined;
    if (roomRef && !room) return;
    for (const id of [...participantIds]) {
      const p = await this.repo.findParticipant(id);
      if (!p || p.status === 'left' || p.userId !== principal.userId) continue;
      // Side reads from either driver do not prove that the guardian is listening.
      if (p.listenerLease && p.listenerLease.state !== 'primary') continue;
      if (room && p.roomId !== room.id) continue;
      await this.setStatus(p, p.status === 'offline' ? 'online' : p.status);
    }
  }

  /** True while the participant has a msg_wait suspended (it is alive, just listening). */
  isWaiting(participantId: string): boolean {
    return this.waits.has(participantId);
  }

  /**
   * Whether a present agent is listening, working or has gone quiet (design 9.1). Derived, not
   * stored: after a hub restart no wait is suspended, so a leftover "waiting" reads by last seen.
   */
  activity(p: Participant): MemberActivity | undefined {
    if ((p.status !== 'online' && p.status !== 'waiting') || isWebSeat(p)) return undefined;
    if (this.isWaiting(p.id)) return 'listening';
    // The optional presence field explains a gap without pretending the member is working.
    if (this.isQuietIdle(p.id)) return 'idle';
    return this.clock.now() - p.lastSeenAt <= this.idleAfterMs ? 'working' : 'idle';
  }

  /**
   * Publishes a presence change for agents that just turned idle. Time alone makes them idle, so
   * without this the Web would keep showing them as working (design 9.1).
   */
  async announceIdle(): Promise<void> {
    // Waiting for the user turned long (15 min) or ran out of protection (60 min).
    for (const id of this.presenceTracker.due()) {
      const p = await this.repo.findParticipant(id);
      if (p && p.status !== 'left') this.publishChange(p);
    }
    const quiet = await this.repo.listStaleParticipants(this.clock.now() - this.idleAfterMs);
    for (const p of quiet) {
      if (this.announcedIdle.has(p.id) || this.isWaiting(p.id) || isWebSeat(p)) continue;
      if (this.presenceTracker.awayActive(p.id)) continue;
      this.announcedIdle.add(p.id);
      this.bus.publish({ type: 'participant.updated', roomId: p.roomId, participantId: p.id });
    }
    // The quick path: an empty wait returned and nothing followed.
    for (const id of [...this.quietSince.keys()]) {
      if (this.announcedIdle.has(id) || this.isWaiting(id) || !this.isQuietIdle(id)) continue;
      const p = await this.repo.findParticipant(id);
      if (!p || p.status === 'left') {
        this.quietSince.delete(id);
        continue;
      }
      if (this.activity(p) !== 'idle' || this.announcedIdle.has(id)) continue;
      this.announcedIdle.add(id);
      this.bus.publish({ type: 'participant.updated', roomId: p.roomId, participantId: p.id });
    }
  }

  async requireRoom(ref: string): Promise<Room> {
    const room = await this.repo.findRoom(ref);
    if (!room) throw new AppError('NOT_FOUND', `Room "${ref}" not found`);
    return room;
  }

  /** Whether this is an active participant of the room owned by the caller; no side effects. */
  async owns(principal: Principal, roomRef: string, participantId: string): Promise<boolean> {
    const room = await this.repo.findRoom(roomRef);
    const p = room ? await this.repo.findParticipant(participantId) : undefined;
    return (
      !!room && !!p && p.roomId === room.id && p.status !== 'left' && p.userId === principal.userId
    );
  }

  /** Resolves an active participant owned by the caller, and marks it as seen. */
  async requireParticipant(
    principal: Principal,
    roomRef: string,
    participantId: string,
    opts: { enteringWait?: boolean } = {},
  ): Promise<ParticipantContext> {
    const room = await this.requireRoom(roomRef);
    const participant = await this.repo.findParticipant(participantId);
    if (!participant || participant.roomId !== room.id || participant.status === 'left') {
      const removed = participant?.roomId === room.id ? removedNotice(participant) : undefined;
      throw new AppError(
        'NOT_A_PARTICIPANT',
        removed ??
          `"${participantId}" is not an active participant of room "${roomRef}"; call room_join first`,
      );
    }
    if (participant.userId !== principal.userId) {
      throw new AppError('FORBIDDEN', 'This participant belongs to another user');
    }
    await this.setStatus(
      participant,
      participant.status === 'offline' ? 'online' : participant.status,
      opts,
    );
    return { room, participant };
  }

  /**
   * Updates presence. `touch: false` keeps lastSeenAt unchanged, for transitions the hub makes
   * on its own (a wait ending, a stale participant going offline) rather than client activity.
   */
  async setStatus(
    participant: Participant,
    status: Participant['status'],
    opts: { touch?: boolean; waitEnd?: boolean; enteringWait?: boolean } = {},
  ): Promise<void> {
    if (opts.touch !== false && !opts.waitEnd) {
      this.lastCall.set(participant.id, this.clock.now());
      this.closedAt.delete(participant.id);
    }
    // A snapshot can show idle before the janitor has announced it. Check before touching
    // lastSeenAt or clearing quietSince, even when the stored status stays online.
    const woke =
      opts.touch !== false &&
      (this.announcedIdle.delete(participant.id) || this.activity(participant) === 'idle');
    // Real client activity ends "renewing" / "interrupted"; a hub-made transition does not.
    const reasonCleared =
      opts.touch !== false &&
      !opts.waitEnd &&
      !opts.enteringWait &&
      this.presenceTracker.clearReason(participant.id);
    if (opts.touch !== false) this.quietSince.delete(participant.id);
    // Offline or gone members show no presence detail, and "waiting for the user" ends.
    const goneCleared =
      (status === 'offline' || status === 'left') &&
      this.presenceTracker.clear(participant.id, { keepTicket: status === 'offline' });
    // After a restart a persisted waiting seat has no live waiter. Normalize it on contact
    // so the next suspended wait also publishes the transition to listening.
    if (status === 'waiting' && !this.isWaiting(participant.id)) status = 'online';
    const changed = participant.status !== status || woke || reasonCleared || goneCleared;
    participant.status = status;
    if (opts.touch !== false) participant.lastSeenAt = this.clock.now();
    await this.repo.updateParticipant(participant.id, {
      status,
      lastSeenAt: participant.lastSeenAt,
      ...(status === 'offline' && { approval: invalidateActive(participant) }),
    });
    if (changed) {
      this.bus.publish({
        type: 'participant.updated',
        roomId: participant.roomId,
        participantId: participant.id,
      });
    }
  }

  /**
   * Marks participants offline that sent nothing for `staleMs` and are not mid-request.
   * Catches agents whose machine went away without closing its MCP session.
   */
  async markStale(staleMs: number, isBusy: (participantId: string) => boolean): Promise<string[]> {
    const stale = await this.repo.listStaleParticipants(this.clock.now() - staleMs);
    const marked: string[] = [];
    for (const p of stale) {
      // A Web seat is a human at a browser; presence there is not tracked (design 9.1).
      if (isBusy(p.id) || isWebSeat(p) || this.presenceTracker.awayActive(p.id)) continue;
      await this.setStatus(p, 'offline', { touch: false });
      marked.push(p.id);
    }
    return marked;
  }

  /** Called when the MCP session that drove these participants goes away. */
  async markOffline(participantIds: Iterable<string>): Promise<void> {
    for (const id of participantIds) {
      const p = await this.repo.findParticipant(id);
      if (!p || p.status === 'left') continue;
      // The close is not an active call: keep lastSeenAt, and remember when it happened.
      this.closedAt.set(id, this.clock.now());
      await this.setStatus(p, 'offline', { touch: false });
    }
  }
}
