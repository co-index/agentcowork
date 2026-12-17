import { approvalView } from './development-approval.js';
import type { JoinResult } from '@agentcowork/shared';
import { handleOf, type Participant, type Room } from '../domain/models.js';
import type { Access } from './access.js';
import type { BoardService } from './board-service.js';
import { contentChars, type ContextMeter } from './context-meter.js';
import type { KnowledgeService } from './knowledge-service.js';
import type { NextActions } from './next-action.js';
import type { Repository } from './ports.js';
import type { Questions } from './questions.js';
import type { ReplyTokens } from './reply-tokens.js';
import { ROOM_RULES, RULES_VERSION } from './rules.js';
import { skillUpdate } from './skill-update.js';
import { nameIndex, toMemberView, toMessageView, toRoomView } from './views.js';

const RECENT_MESSAGES = 30;
/** Cap on pending questions handed over by room_join; the oldest come first. */
const PENDING_QUESTIONS = 20;

/** Assembles what room_join and room_create hand to a member. */
export class JoinResults {
  constructor(
    private readonly repo: Repository,
    private readonly access: Access,
    private readonly tokens: ReplyTokens,
    private readonly board: BoardService,
    private readonly questions: Questions,
    /** next_action for join results (design 8.10). */
    private readonly nextActions: NextActions,
    private readonly meter: ContextMeter,
    private readonly skillVersion?: string,
    /** Related rooms and repository profiles for join results (design 8.9). */
    private readonly knowledge?: KnowledgeService,
  ) {}

  async build(
    stale: Room,
    participant: Participant,
    options: { preview?: boolean } = {},
  ): Promise<JoinResult> {
    // The join itself may have lifted a pause.
    const room = (await this.repo.findRoom(stale.id)) ?? stale;
    const members = await this.repo.listParticipants(room.id);
    // A status poll must neither advance state nor repeatedly inject room history into the coder.
    if (options.preview)
      return {
        participant_id: participant.id,
        handle: handleOf(participant),
        room: toRoomView(room, members),
        members: [],
        board_summary: {},
        recent_messages: [],
        sync: { current_seq: participant.lastSeenSeq, reply_token: '' },
        rules: 'Listener control response only. Keep your current room rules and confirmed cursor.',
        rules_version: RULES_VERSION,
        next_action: { do: 'wait', why: 'Check listener status before coding.' },
      };
    const recent = await this.repo.listMessages(room.id, { limit: RECENT_MESSAGES });
    // Derive from what we return, so a message landing in between is never silently skipped.
    const currentSeq = recent.at(-1)?.seq ?? 0;
    const names = nameIndex(members);
    const owed = (await this.questions.owedBy(participant)).slice(0, PENDING_QUESTIONS);
    const boardSummary = await this.board.summary(room.id);
    // A join starts a fresh context; what it hands over is the first thing counted (design 12.5).
    this.meter.reset(
      participant.id,
      contentChars(recent) +
        contentChars(Object.values(boardSummary).map((s) => ({ content: s.excerpt }))),
      { rotates: participant.client?.mode !== 'foreground' },
    );
    return {
      participant_id: participant.id,
      handle: handleOf(participant),
      room: toRoomView(room, members),
      members: members
        .filter((m) => m.status !== 'left')
        .map((m) =>
          toMemberView(
            m,
            this.access.activity(m),
            this.access.presence(m),
            this.access.listener(m),
            approvalView(room, m),
          ),
        ),
      board_summary: boardSummary,
      recent_messages: recent.map((m) => toMessageView(m, names)),
      sync: await this.tokens.issue(participant, currentSeq),
      rules: ROOM_RULES,
      rules_version: RULES_VERSION,
      ...skillUpdate(participant.client, this.skillVersion),
      ...(owed.length ? { pending_questions: owed.map((m) => toMessageView(m, names)) } : {}),
      ...(await this.knowledge?.forJoin(room, members)),
      next_action: await this.nextActions.forMember(room, participant, members, {
        owedSeqs: owed.map((m) => m.seq),
      }),
    };
  }
}
