import type { ClientInfo, JoinResult, RepoInfo, RoomJoinInput } from '@agentcowork/shared';
import { flattenStrings, singleLine } from '../security/untrusted.js';
import { AppError } from '../domain/errors.js';
import {
  actorLabel,
  assignHandle,
  handleOf,
  isWebSeat,
  mentions,
  REMOVED_PREFIX,
  sameRepo,
  type Actor,
  type Participant,
  type Principal,
  type Room,
} from '../domain/models.js';
import { invalidateActive } from './development-approval.js';
import type { Access } from './access.js';
import { newId } from './ids.js';
import type { JoinResults } from './join-result.js';
import type { Clock, EventBus, Repository } from './ports.js';
import { redact } from '../security/redact.js';
import type { RoomHosts } from './room-hosts.js';
import { RULES_VERSION } from './rules.js';
import type { Thread } from './thread.js';

/** Adding, resuming and removing members of a room. */
export class RoomMembers {
  constructor(
    private readonly repo: Repository,
    private readonly bus: EventBus,
    private readonly access: Access,
    private readonly thread: Thread,
    private readonly clock: Clock,
    private readonly hosts: RoomHosts,
    private readonly joinResults: JoinResults,
    /** Lifts an idle pause when an agent comes back (StageService.resumeIdleOnReturn). */
    private readonly resumeIdleOnReturn?: (roomId: string, who: string) => Promise<unknown>,
    /** Drops in-memory per-member state when a member leaves or is removed. */
    private readonly onGone?: (participantId: string) => void,
  ) {}

  /**
   * Removes a member. Status, system message and host handling happen in one critical section, so a
   * member that came back meanwhile keeps its seat. `guard` runs under the lock with the fresh room.
   */
  async removeMember(
    room: Room,
    p: Participant,
    actor: Actor,
    reason?: string,
    guard?: (fresh: Room) => void,
  ): Promise<void> {
    const by = actorLabel(actor);
    await this.thread.lock(room.id, async () => {
      if (guard) guard((await this.repo.findRoom(room.id)) ?? room);
      const cur = await this.repo.findParticipant(p.id);
      if (!cur || cur.status === 'left') return;
      // Any member, whatever its state; it can come back with its participant_id (design 8.5).
      await this.repo.updateParticipant(p.id, {
        status: 'left',
        listenerLease: null,
        approval: invalidateActive(cur),
        leftAt: this.clock.now(),
        leaveSummary: `${REMOVED_PREFIX}${by}.${reason ? ` Reason: ${redact(reason).text}` : ''}`,
      });
      this.access.forget(p.id);
      this.bus.publish({ type: 'participant.updated', roomId: room.id, participantId: p.id });
      // Addressed to the member, so its pending msg_wait wakes and it learns it was removed.
      await this.thread.systemLocked(
        room.id,
        `${p.displayName} was removed by ${by}${reason ? ` (${redact(reason).text})` : ''}. ` +
          `${p.displayName}: stop and report to your local user; you can come back later with ` +
          'room_join and your participant_id.',
        { mentions: [p.id] },
      );
      await this.hosts.dropHostIfGoneLocked(room.id, p, actor);
      this.onGone?.(p.id);
    });
  }

  /** A member leaves on its own; `message` is the system message announcing it. */
  async leaveMember(
    room: Room,
    p: Participant,
    actor: Actor,
    leave: { summary?: string; message: string },
  ): Promise<void> {
    await this.thread.lock(room.id, async () => {
      const cur = await this.repo.findParticipant(p.id);
      if (!cur || cur.status === 'left') return;
      const now = this.clock.now();
      await this.repo.updateParticipant(p.id, {
        status: 'left',
        listenerLease: null,
        approval: invalidateActive(cur),
        leftAt: now,
        lastSeenAt: now,
        leaveSummary: leave.summary === undefined ? null : redact(leave.summary).text,
      });
      this.access.forget(p.id);
      this.bus.publish({ type: 'participant.updated', roomId: room.id, participantId: p.id });
      await this.thread.systemLocked(room.id, leave.message);
      await this.hosts.dropHostIfGoneLocked(room.id, p, actor);
      this.onGone?.(p.id);
    });
  }

  async addParticipant(
    principal: Principal,
    room: Room,
    input: Pick<RoomJoinInput, 'role' | 'owner' | 'display_name' | 'repo' | 'client'>,
    driver?: string,
  ): Promise<Participant> {
    input = cleanJoinInput(input);
    const now = this.clock.now();
    const repo = input.repo ? sanitizeRepo(input.repo) : null;
    // Several members may share a role, e.g. two frontend repos (design 8.6).
    const existing = await this.repo.listParticipants(room.id);
    const label = repo?.name ?? input.display_name ?? principal.name;
    const participant: Participant = {
      id: newId('p'),
      roomId: room.id,
      userId: principal.userId,
      role: input.role,
      displayName: uniqueName(
        input.display_name ??
          defaultDisplayName(input.owner, input.role, repo?.name ?? principal.name),
        existing.filter((m) => m.status !== 'left'),
      ),
      owner: input.owner ?? null,
      // A member that left frees its handle for the next member of the same role and repo, so
      // someone coming back under a new identity is not renamed "<role>.<repo>-2" (design 8.6).
      handle: assignHandle(
        input.role,
        label,
        existing.filter(
          (m) => !(m.status === 'left' && m.role === input.role && sameRepoName(m.repo, repo)),
        ),
      ),
      repo,
      client: input.client ?? null,
      status: 'online',
      lastSeenAt: now,
      lastSeenSeq: 0,
      joinedAt: now,
      leftAt: null,
      leaveSummary: null,
      rulesVersion: RULES_VERSION,
      development: null,
    };
    await this.repo.createParticipant(participant);
    this.access.approvals.bind(participant.id, driver);
    this.bus.publish({
      type: 'participant.updated',
      roomId: room.id,
      participantId: participant.id,
    });
    return participant;
  }

  /**
   * The participant a join should resume: the explicit `participant_id`, or else, when exactly one
   * seat of this user has the same owner, role and repository, that seat: offline, left, waiting
   * with no real waiter (left behind by a restart), or online in the same checkout. Several such
   * seats are never guessed between: they come back as `ambiguous` so the caller can say which.
   */
  async findResumable(
    principal: Principal,
    roomId: string,
    input: RoomJoinInput,
  ): Promise<{ participant?: Participant; ambiguous?: Participant[]; implicit: boolean }> {
    // Stored fields were cleaned on the way in; compare like with like (design 10.2).
    input = cleanJoinInput(input);
    if (input.participant_id) {
      const p = await this.repo.findParticipant(input.participant_id);
      // A participant that left (e.g. after a pause) may come back with its identity.
      if (!p || p.roomId !== roomId) {
        throw new AppError(
          'NOT_A_PARTICIPANT',
          `"${input.participant_id}" cannot be resumed in this room; join without participant_id`,
        );
      }
      if (p.userId !== principal.userId) {
        throw new AppError('FORBIDDEN', 'This participant belongs to another user');
      }
      return { participant: p, implicit: false };
    }
    const repo = input.repo ?? null;
    const owner = normalizeOwner(input.owner);
    const members = await this.repo.listParticipants(roomId);
    const candidates = members
      .filter(
        (m) =>
          m.userId === principal.userId &&
          m.role === input.role &&
          // A Web seat is only resumed explicitly (design 9.1).
          !isWebSeat(m) &&
          // Two developers may share a user id (Host mode), role and repo name: owner tells them apart.
          // A join without owner (older skills) keeps the old rule; several fits are then ambiguous.
          (!normalizeOwner(m.owner) || !owner || normalizeOwner(m.owner) === owner) &&
          sameRepo(m.repo, repo) &&
          // Without a repo (e.g. two testers), only the same name is the same member (design 8.6).
          (repo || m.repo || !input.display_name || m.displayName === input.display_name) &&
          ((m.listenerLease && m.listenerLease.state !== 'primary') ||
            m.status === 'offline' ||
            m.status === 'left' ||
            // "waiting" with no suspended wait is a leftover of a hub restart.
            (m.status === 'waiting' && !this.access.isWaiting(m.id)) ||
            // A restarted agent that forgot its id: same checkout, old one not listening.
            (m.status === 'online' && !!m.repo?.worktree && m.repo.worktree === repo?.worktree)),
      )
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt);
    // Seats that left are nobody's live seat: the latest one is fine. Several live ones are not.
    const live = candidates.filter((m) => m.status !== 'left');
    if (live.length > 1) return { ambiguous: live, implicit: true };
    return { participant: live[0] ?? candidates[0], implicit: true };
  }

  async resume(
    room: Room,
    found: Participant,
    input: RoomJoinInput,
    implicit = false,
    driver?: string,
  ): Promise<JoinResult> {
    input = cleanJoinInput(input);
    const since = found.lastSeenSeq;
    const missed = await this.repo.listMessages(room.id, { afterSeq: since, limit: 1000 });
    const fromOthers = missed.filter((m) => m.participantId !== found.id);
    const mentioned = fromOthers
      .filter((m) => m.senderType !== 'system' && mentions(m, found))
      .map((m) => m.seq);

    // Status, host role and the announcement in one critical section, so a concurrent leave or
    // removal cannot interleave with the return.
    const fresh = await this.thread.lock(room.id, async () => {
      const p = (await this.repo.findParticipant(found.id)) ?? found;
      const lease = p.listenerLease;
      if (
        lease &&
        (lease.state !== 'primary' ||
          !driver ||
          (lease.guardian === driver && lease.primary !== driver) ||
          (driver !== lease.primary &&
            (this.access.isWaiting(p.id) ||
              (p.status === 'waiting' && this.access.lastCallAt(p.id) !== undefined))))
      ) {
        throw new AppError(
          'FORBIDDEN',
          'This seat has a listener. The primary must reclaim it first.',
        );
      }
      const wasLeft = p.status === 'left';
      // A newcomer of the same repo may have taken the handle this member freed by leaving.
      const others = wasLeft
        ? (await this.repo.listParticipants(room.id)).filter((m) => m.id !== p.id)
        : [];
      const handleTaken = others.some((m) => m.status !== 'left' && handleOf(m) === handleOf(p));
      // An implicit recovery never rewrites whose seat this is; it may only fill in a missing owner.
      const newOwner = input.owner && (!implicit || !p.owner) && input.owner !== p.owner;
      const approval = invalidateActive(p);
      const changes = {
        ...(approval && { approval }),
        ...(lease && driver && lease.primary !== driver
          ? {
              listenerLease: {
                ...lease,
                primary: driver,
                reclaimHash: '',
                generation: lease.generation + 1,
              },
            }
          : {}),
        ...(input.display_name ? { displayName: input.display_name } : {}),
        ...(newOwner ? { owner: input.owner } : {}),
        // A member named by the old default ("frontend·web") takes the new one once it says whose it is.
        ...(!input.display_name &&
        input.owner &&
        (!implicit || !p.owner || newOwner) &&
        p.repo?.name &&
        p.displayName === `${p.role}·${p.repo.name}`
          ? { displayName: defaultDisplayName(input.owner, p.role, p.repo.name) }
          : {}),
        ...(input.repo ? { repo: sanitizeRepo(input.repo) } : {}),
        ...(input.client ? { client: mergeClient(p.client, input.client) } : {}),
        ...(wasLeft ? { leftAt: null, leaveSummary: null } : {}),
        // room_join hands out the current rules (design 12.3).
        ...(p.rulesVersion !== RULES_VERSION ? { rulesVersion: RULES_VERSION } : {}),
        ...(handleTaken
          ? {
              handle: assignHandle(p.role, p.repo?.name ?? p.displayName, others),
            }
          : {}),
      };
      if (Object.keys(changes).length > 0) await this.repo.updateParticipant(p.id, changes);
      this.access.approvals.bind(p.id, driver);
      const fresh = { ...p, ...(await this.repo.findParticipant(p.id))! };
      await this.access.setStatus(fresh, 'online');
      // Coming back ends "waiting for the user" and any listening gap (design 9.1.1).
      this.access.clearAway(fresh);
      await this.thread.systemLocked(
        room.id,
        `${fresh.displayName} ${wasLeft ? 'rejoined' : 'reconnected'}.`,
      );
      if (wasLeft) await this.hosts.restoreFormerHostLocked(room.id, fresh);
      return fresh;
    });
    // E.g. back from developing during "integrate", after the room went quiet (design 8.3).
    await this.resumeIdleOnReturn?.(room.id, fresh.displayName);

    const result = await this.joinResults.build(room, fresh);
    const unseen = fromOthers.filter((m) => m.seq < (result.recent_messages[0]?.seq ?? 0)).length;
    const hint = [
      `Welcome back. ${fromOthers.length} message(s) from others arrived while you were away.`,
      mentioned.length
        ? `You were mentioned in seq ${mentioned.join(', ')}: answer those first.`
        : '',
      result.pending_questions?.length
        ? `You still owe answers to the questions in pending_questions (seq ${result.pending_questions
            .map((q) => q.seq)
            .join(', ')}); reply to each with reply_to_seq set to its seq.`
        : '',
      unseen > 0
        ? `${unseen} of them are older than recent_messages; read them with msg_list(after_seq=${since}).`
        : '',
      'Check board_get for decisions made meanwhile.',
    ]
      .filter(Boolean)
      .join(' ');
    return {
      ...result,
      resumed: {
        missed_count: fromOthers.length,
        mentioned_seqs: mentioned,
        since_seq: since,
        hint,
      },
    };
  }
}

/** Strips credentials from the remote URL and masks secrets in the other repo fields. */
function sanitizeRepo(repo: RepoInfo): RepoInfo {
  const clean = (value: string) => redact(value).text;
  return {
    ...repo,
    name: clean(repo.name),
    ...(repo.remote_url !== undefined
      ? { remote_url: clean(repo.remote_url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/i, '$1')) }
      : {}),
    ...(repo.branch !== undefined ? { branch: clean(repo.branch) } : {}),
    ...(repo.worktree !== undefined ? { worktree: clean(repo.worktree) } : {}),
  };
}

/** "frontend·mall-web", or "frontend·mall-web #2" when a present member already has the name. */
function uniqueName(name: string, members: readonly Participant[]): string {
  const taken = new Set(members.map((m) => m.displayName));
  if (!taken.has(name)) return name;
  for (let n = 2; ; n++) if (!taken.has(`${name} #${n}`)) return `${name} #${n}`;
}

/** Same repository by name; members without a repo never match. */
function sameRepoName(a: { name: string } | null, b: { name: string } | null): boolean {
  return !!a?.name && a.name === b?.name;
}

/**
 * New client info from a rejoin, merged field by field: what the caller did not send (a resumed
 * session has no handshake and no client block, so it arrives as a placeholder name) keeps the
 * value recorded earlier.
 */
export function mergeClient(old: ClientInfo | null, next: ClientInfo): ClientInfo {
  if (!old) return next;
  const defined = Object.fromEntries(
    Object.entries(next).filter(([, v]) => v !== undefined),
  ) as ClientInfo;
  // "unknown", or just the handshake name echoed back, says nothing about what the agent is.
  const placeholderName =
    next.name === 'unknown' ||
    (Object.keys(defined).every((k) => k === 'name' || k === 'mcp_client') &&
      next.name === next.mcp_client?.name);
  const merged: ClientInfo = { ...old, ...defined };
  if (placeholderName && old.name) merged.name = old.name;
  if (!next.mcp_client && old.mcp_client) merged.mcp_client = old.mcp_client;
  return merged;
}

function normalizeOwner(owner: string | null | undefined): string {
  return (owner ?? '').trim().toLowerCase();
}

/** "Ann·frontend·mall-web": whose agent, which side, which repository (design 8.6). */
function defaultDisplayName(owner: string | undefined, role: string, repoOrUser: string): string {
  return owner ? `${owner}·${role}·${repoOrUser}` : `${role}·${repoOrUser}`;
}

/** Flattens the short fields a joining agent reports, before anything stores them (design 10.2). */
function cleanJoinInput<
  T extends Partial<Pick<RoomJoinInput, 'owner' | 'display_name' | 'repo' | 'client'>>,
>(input: T): T {
  const line = (v: string | undefined) =>
    v === undefined ? undefined : singleLine(v) || undefined;
  return {
    ...input,
    ...(input.display_name !== undefined ? { display_name: line(input.display_name) } : {}),
    ...(input.owner !== undefined ? { owner: line(input.owner) } : {}),
    ...(input.repo ? { repo: flattenStrings(input.repo) } : {}),
    ...(input.client ? { client: flattenStrings(input.client) } : {}),
  };
}
