import { singleLine, singleLineOr } from '../security/untrusted.js';
import {
  firstLine,
  initialStage,
  type HostTransferInput,
  type MemberRemoveInput,
  type ClientUsageResult,
  type JoinResult,
  type RoomCreateInput,
  type RoomJoinInput,
  type RoomLeaveInput,
  type RoomListInput,
  type RoomSummaryView,
} from '@agentcowork/shared';
import { AppError } from '../domain/errors.js';
import { handleOf, type Principal, type Room } from '../domain/models.js';
import type { Access } from './access.js';
import type { BoardService } from './board-service.js';
import type { KnowledgeService } from './knowledge-service.js';
import type { ContextMeter } from './context-meter.js';
import type { NextActions } from './next-action.js';
import { clientUsage } from './client-usage.js';
import { newId, randomToken } from './ids.js';
import { ListenerHandoff } from './listener-handoff.js';
import { JoinResults } from './join-result.js';
import type { Clock, EventBus, Repository } from './ports.js';
import type { Questions } from './questions.js';
import { PROTOCOL_VERSION } from '../domain/protocol.js';
import type { ReplyTokens } from './reply-tokens.js';
import { RoomHosts } from './room-hosts.js';
import { RoomMembers } from './room-members.js';
import type { Thread } from './thread.js';
import { toRoomView } from './views.js';

export class RoomService {
  readonly handoffs: ListenerHandoff;
  private readonly hosts: RoomHosts;
  private readonly joinResults: JoinResults;
  private readonly members: RoomMembers;

  constructor(
    private readonly repo: Repository,
    bus: EventBus,
    private readonly access: Access,
    private readonly thread: Thread,
    tokens: ReplyTokens,
    private readonly board: BoardService,
    questions: Questions,
    private readonly clock: Clock,
    /** next_action for join results (design 8.10). */
    nextActions: NextActions,
    meter: ContextMeter,
    skillVersion?: string,
    /** Lifts an idle pause when an agent comes back (StageService.resumeIdleOnReturn). */
    private readonly resumeIdleOnReturn?: (roomId: string, who: string) => Promise<unknown>,
    /** Related rooms and repository profiles for join results (design 8.9). */
    private readonly knowledge?: KnowledgeService,
  ) {
    this.hosts = new RoomHosts(repo, bus, access, thread);
    this.joinResults = new JoinResults(
      repo,
      access,
      tokens,
      board,
      questions,
      nextActions,
      meter,
      skillVersion,
      knowledge,
    );
    this.handoffs = new ListenerHandoff(repo, access, bus, thread, tokens, this.joinResults, clock);
    this.members = new RoomMembers(
      repo,
      bus,
      access,
      thread,
      clock,
      this.hosts,
      this.joinResults,
      resumeIdleOnReturn,
      (id) => {
        access.forget(id);
        meter.forget(id);
      },
    );
  }

  async list(input: RoomListInput = {}): Promise<{ rooms: RoomSummaryView[] }> {
    const rooms = await this.repo.listRooms(input.status ?? ['open', 'paused']);
    const out: RoomSummaryView[] = [];
    for (const room of rooms) out.push(await this.summarize(room));
    return { rooms: out };
  }

  async summarize(room: Room): Promise<RoomSummaryView> {
    const members = await this.repo.listParticipants(room.id);
    const [summary] = await this.repo.listBoard(room.id, ['summary']);
    return {
      ...toRoomView(room, members),
      // Reaches agents unfenced through room_list, so flatten it like other short fields.
      summary: summary ? singleLine(firstLine(summary.content)) || null : null,
      member_count: members.filter((m) => m.status !== 'left').length,
      last_message_at: room.lastMessageAt ? new Date(room.lastMessageAt).toISOString() : null,
      created_at: new Date(room.createdAt).toISOString(),
    };
  }

  /** Creates a room; the creator joins immediately and becomes its host. */
  async create(principal: Principal, input: RoomCreateInput, driver?: string): Promise<JoinResult> {
    const room: Room = {
      id: newId('r'),
      slug: input.slug ?? '',
      title: singleLineOr(input.title, 'Untitled'),
      type: input.type,
      stage: initialStage(input.type),
      status: 'open',
      hostParticipantId: null,
      createdBy: principal.userId,
      settings: { protocol: PROTOCOL_VERSION },
      stageStartedSeq: 0,
      budgetStartSeq: 0,
      lastMessageAt: this.clock.now(),
      createdAt: this.clock.now(),
      closedAt: null,
    };
    if (input.slug) {
      await this.repo.createRoom(room);
    } else {
      await this.createWithGeneratedSlug(room);
    }

    const participant = await this.members.addParticipant(principal, room, input, driver);
    await this.repo.updateRoom(room.id, { hostParticipantId: participant.id });
    room.hostParticipantId = participant.id;

    await this.thread.system(
      room.id,
      `Room "${room.title}" created by ${participant.displayName} (host).`,
    );
    if (input.requirement?.trim()) {
      await this.board.update(
        { kind: 'agent', principal, participant },
        room.id,
        {
          key:
            room.type === 'bug'
              ? 'bug.symptom'
              : room.type === 'discussion'
                ? 'topic'
                : 'requirement',
          content: input.requirement,
          base_version: 0,
        },
        { announce: false },
      );
      await this.thread.append({
        roomId: room.id,
        senderType: 'agent',
        participantId: participant.id,
        userId: principal.userId,
        senderName: null,
        senderRole: null,
        kind: 'chat',
        content: `## ${CREATE_HEADINGS[room.type]}\n\n${input.requirement}`,
        mentions: [],
        replyToSeq: null,
        evidence: [],
        ready: false,
      });
    }
    return this.joinResults.build(room, participant);
  }

  async join(principal: Principal, input: RoomJoinInput, driver?: string): Promise<JoinResult> {
    if (input.handoff) {
      if (!driver) throw new AppError('FORBIDDEN', 'A handoff requires an MCP driver');
      return this.handoffs.transition(principal, input, driver);
    }
    const room = await this.access.requireRoom(input.room);
    if (room.status === 'closed' || room.status === 'archived') {
      throw new AppError('ROOM_CLOSED', `Room "${input.room}" is ${room.status}`);
    }
    const found = await this.members.findResumable(principal, room.id, input);
    if (found.participant) {
      const p = found.participant;
      const resume = () => this.members.resume(room, p, input, found.implicit, driver);
      // A join without a seat id was not serialized by the MCP gate.
      return found.implicit && driver
        ? this.handoffs.run('room_join', { participant_id: p.id }, driver, resume)
        : resume();
    }
    if (found.ambiguous) {
      // Several live seats fit and none is guessed; a new seat would be a ghost member that also
      // counts for "everyone ready". The caller says which one it is (design 8.6).
      const ids = found.ambiguous.map((m) => `${m.id} (${m.displayName}, ${m.status})`).join('; ');
      throw new AppError(
        'INVALID_ARGUMENT',
        `Several seats of ${input.role} in this room fit your owner and repository: ${ids}. ` +
          'Call room_join again with the participant_id that is yours (the first is the most recently active).',
      );
    }

    const participant = await this.members.addParticipant(principal, room, input, driver);
    await this.thread.system(
      room.id,
      `${participant.displayName} joined as ${participant.role}` +
        (participant.repo ? ` (repo: ${participant.repo.name})` : '') +
        '.',
    );
    await this.resumeIdleOnReturn?.(room.id, participant.displayName);
    return this.joinResults.build(room, participant);
  }

  async closeByHuman(principal: Principal, roomRef: string, name: string): Promise<{ ok: true }> {
    const room = await this.access.requireRoom(roomRef);
    return this.thread.lock(room.id, async () => {
      const fresh = (await this.repo.findRoom(room.id)) ?? room;
      if (fresh.status === 'closed' || fresh.status === 'archived') {
        throw new AppError('ROOM_CLOSED', `Room is ${fresh.status}`);
      }
      await this.access.approvals.invalidate(room.id);
      await this.repo.updateRoom(room.id, { status: 'closed', closedAt: this.clock.now() });
      await this.thread.systemLocked(room.id, `Room closed by ${name || principal.name}.`, {
        broadcast: true,
      });
      return { ok: true as const };
    });
  }

  /**
   * Reopens a closed room as paused (design 8.5): its members left when it closed and cannot be
   * woken, so a human resumes it once they are back. Idempotent for open and paused rooms.
   */
  async reopenByHuman(principal: Principal, roomRef: string, name: string) {
    const room = await this.access.requireRoom(roomRef);
    return this.thread.lock(room.id, async () => {
      const fresh = (await this.repo.findRoom(room.id)) ?? room;
      if (fresh.status === 'archived') throw new AppError('ROOM_CLOSED', 'Room is archived');
      if (fresh.status !== 'closed') return { status: fresh.status };
      const who = name || principal.name;
      await this.repo.updateRoom(room.id, {
        status: 'paused',
        closedAt: null,
        settings: { ...fresh.settings, pauseReason: `reopened by ${who}`, pauseKind: 'human' },
      });
      await this.thread.systemLocked(
        room.id,
        `Room reopened by ${who}. It stays paused until a human (or the host via stage_set) ` +
          'resumes it; members then call room_join again with their participant_id, catch up and ' +
          'continue. Development approvals from before the close stay invalid: ask again.',
        { broadcast: true },
      );
      return { status: 'paused' as const };
    });
  }

  /** Host role changes (design 8.7): handover by the host, takeover from an absent one, or a human. */
  async transferHostByAgent(
    principal: Principal,
    input: HostTransferInput,
  ): Promise<{ host: { participant_id: string; display_name: string }; previous: string | null }> {
    const { room, participant } = await this.access.requireParticipant(
      principal,
      input.room,
      input.participant_id,
    );
    return this.hosts.transferHost(
      { kind: 'agent', principal, participant },
      room,
      input.to,
      input.reason,
    );
  }

  async transferHostByHuman(principal: Principal, roomRef: string, name: string, to: string) {
    const room = await this.access.requireRoom(roomRef);
    return this.hosts.transferHost({ kind: 'human', principal, name }, room, to);
  }

  async leave(
    principal: Principal,
    input: RoomLeaveInput,
  ): Promise<{ ok: true; repo_profile_version?: number }> {
    const { room, participant } = await this.access.requireParticipant(
      principal,
      input.room,
      input.participant_id,
    );
    // Fail before anything changes when the profile has no repository to belong to.
    if (input.repo_profile) this.knowledge?.requireRepoName(participant);
    if (input.next_host) {
      if (room.hostParticipantId !== participant.id) {
        throw new AppError('FORBIDDEN', 'Only the host can pass next_host when leaving');
      }
      // Hand over first, so a bad next_host fails before anyone has left.
      await this.hosts.transferHost(
        { kind: 'agent', principal, participant },
        room,
        input.next_host,
      );
    }
    const profileVersion = input.repo_profile
      ? await this.knowledge?.saveFromMember(room, participant, input.repo_profile)
      : undefined;
    await this.members.leaveMember(
      room,
      participant,
      { kind: 'agent', principal, participant },
      {
        summary: input.summary,
        message:
          `${participant.displayName} left` +
          (profileVersion
            ? ` (updated the profile of repo ${participant.repo!.name} to v${profileVersion})`
            : '') +
          '.' +
          (input.summary ? `\n\nSummary:\n${input.summary}` : ''),
      },
    );
    return { ok: true, ...(profileVersion ? { repo_profile_version: profileVersion } : {}) };
  }

  /** A human removes a member from the Web UI, e.g. a stale one left behind by a restart. */
  async removeByHuman(
    principal: Principal,
    roomRef: string,
    participantId: string,
    name: string,
  ): Promise<{ ok: true }> {
    const room = await this.access.requireRoom(roomRef);
    const p = await this.repo.findParticipant(participantId);
    if (!p || p.roomId !== room.id) {
      throw new AppError('NOT_FOUND', `No participant "${participantId}" in this room`);
    }
    await this.members.removeMember(room, p, {
      kind: 'human',
      principal,
      name: name || principal.name,
    });
    return { ok: true };
  }

  /**
   * The host removes a member, e.g. one that joined by mistake and stopped listening, so it no
   * longer counts for ready or MEMBERS_OFFLINE (design 8.5). Same effect as a human removing it.
   */
  async removeByHost(principal: Principal, input: MemberRemoveInput): Promise<{ ok: true }> {
    const { room, participant } = await this.access.requireParticipant(
      principal,
      input.room,
      input.participant_id,
    );
    const requireHost = (fresh: Room) => {
      if (fresh.hostParticipantId !== participant.id) {
        throw new AppError(
          'FORBIDDEN',
          'Only the host may remove members; ask the host, or a human on the Web',
        );
      }
    };
    // Cheap early failure; checked again under the room lock before anything changes.
    requireHost(room);
    const members = await this.repo.listParticipants(room.id);
    const target = members.find(
      (m) => m.status !== 'left' && (m.id === input.target || handleOf(m) === input.target),
    );
    if (!target) {
      throw new AppError('NOT_FOUND', `No member "${input.target}" in this room`);
    }
    if (target.id === participant.id) {
      throw new AppError('INVALID_ARGUMENT', 'You cannot remove yourself; use room_leave');
    }
    await this.members.removeMember(
      room,
      target,
      { kind: 'agent', principal, participant },
      input.reason,
      requireHost,
    );
    return { ok: true };
  }

  /**
   * Which agent tools and models people join with, across all rooms (design 12.4). Web seats are
   * people at a browser, not agents, and are left out.
   */
  clientUsage(): Promise<ClientUsageResult> {
    return clientUsage(this.repo);
  }

  private async createWithGeneratedSlug(room: Room): Promise<void> {
    const prefix = SLUG_PREFIXES[room.type];
    for (let attempt = 0; ; attempt++) {
      room.slug = `${prefix}-${randomToken(6).toUpperCase()}`;
      try {
        await this.repo.createRoom(room);
        return;
      } catch (err) {
        if (!(err instanceof AppError && err.code === 'SLUG_TAKEN') || attempt >= 5) throw err;
      }
    }
  }
}

/** Generated slugs: REQ-…, BUG-…, TALK-…. */
const SLUG_PREFIXES: Record<Room['type'], string> = {
  feature: 'REQ',
  bug: 'BUG',
  discussion: 'TALK',
};

/** Heading of the creator's first message, which carries the room's opening text. */
const CREATE_HEADINGS: Record<Room['type'], string> = {
  feature: 'Requirement',
  bug: 'Bug report',
  discussion: 'Question to discuss',
};
