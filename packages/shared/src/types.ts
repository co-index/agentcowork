import type {
  DeliveryCheck,
  DeliveryStatus,
  DevelopmentStatus,
  MessageKind,
  ParticipantStatus,
  Role,
  RoomStatus,
  RoomType,
  SenderType,
  Stage,
} from './enums.js';
import type { ClientInfo, Evidence, FeedbackCategory, RepoInfo } from './schemas.js';

/** Wire-level shapes returned to agents and browsers (snake_case, ISO timestamps). */

export interface MessageView {
  seq: number;
  sender_type: SenderType;
  participant_id: string | null;
  sender: string;
  /** Role a human chose when speaking on the Web (agents: see the member list). */
  sender_role: string | null;
  kind: MessageKind;
  content: string;
  mentions: string[];
  reply_to_seq: number | null;
  evidence: Evidence[];
  ready: boolean;
  created_at: string;
}

/**
 * What a present agent is doing (design 9.1). listening: blocked in msg_wait, a new message wakes
 * it; working: between waits but active recently; idle: no msg_wait or request for a while, so
 * its loop has probably stopped and a mention will go unanswered until someone nudges it.
 */
export type MemberActivity = 'listening' | 'working' | 'idle';

/**
 * Why a present agent is not blocked in msg_wait, finer than `activity` (design 9.1.1).
 * renewing: an empty wait just returned, the next call is due; interrupted: the wait was cancelled
 * or its response dropped and nothing followed; waiting_for_user: the member announced it stops to
 * wait for its local user (msg_post away). Absent while a wait is really suspended. Times are UTC.
 */
export interface PresenceView {
  state: 'renewing' | 'interrupted' | 'waiting_for_user';
  since: string;
  last_wait_at?: string;
  /** Only for waiting_for_user: the wait has lasted long enough to deserve a nudge. */
  overdue?: boolean;
}

/** Structured evidence for an unlistened-member feedback event; never business text or paths. */
export interface ListenerEvidence {
  role: string;
  reason:
    | 'client_closed'
    | 'interrupted'
    | 'not_renewed'
    | 'offline_before_restart'
    | 'not_resumed'
    | 'unknown';
  last_active_at: string;
  closed_at?: string;
  last_wait_at?: string;
  since: string;
  owed_seqs: number[];
}

/** A member's development progress; separate from whether its agent is listening (design 8.8). */
export interface DevelopmentView {
  status: DevelopmentStatus;
  /** Version of the board section "contract" the work is based on; null when it had none. */
  contract_version: number | null;
  updated_at: string;
}

/** Only non-secret listener state is published to the room. */
export interface ListenerView {
  state: 'pending' | 'guardian' | 'interrupted' | 'primary';
  since: string;
}

/** Private to the room_join response for the handoff operation. */
export interface HandoffResult {
  state: ListenerView['state'];
  generation: number;
  since_seq: number;
  listening: boolean;
  approval_valid?: boolean;
  ticket?: string;
  reclaim_token?: string;
  guard_token?: string;
}

/** What the seat reported, not an independent attestation by the Hub. */
export interface ApprovalView {
  state: 'required' | 'waiting' | 'approved' | 'deferred' | 'revising' | 'finished';
  mode?: 'primary' | 'session' | 'subagent';
  started?: boolean;
}

export interface MemberView {
  approval?: ApprovalView;
  listener?: ListenerView;
  participant_id: string;
  role: Role;
  /** "frontend", or "frontend.mall-web" when the role has several members: board keys and mentions (design 8.6). */
  handle: string;
  display_name: string;
  /** The person whose agent this is, as the agent reported it; null for older members. */
  owner: string | null;
  status: ParticipantStatus;
  repo: RepoInfo | null;
  client: ClientInfo | null;
  /** Last request from this participant's agent (ISO). */
  last_seen_at: string;
  /** Only for present (online / waiting) agents; absent for Web seats. */
  activity?: MemberActivity;
  /** Why the agent is not listening right now, when the hub knows (design 9.1.1). */
  presence?: PresenceView;
  /** Absent until the member reports progress or a delivery in integrate / fix / verify. */
  development?: DevelopmentView;
}

export interface RoomView {
  id: string;
  slug: string;
  title: string;
  type: RoomType;
  stage: Stage;
  status: RoomStatus;
  host: { participant_id: string; display_name: string } | null;
}

/** Which code a board version is based on. */
export interface BasedOn {
  branch?: string;
  commit?: string;
}

export interface BoardSectionView {
  key: string;
  content: string;
  version: number;
  updated_by: string;
  updated_at: string;
  based_on?: BasedOn;
}

export interface RoomSummaryView extends RoomView {
  /** First line of the board "summary" section, written by the host before done (design 6.2). */
  summary: string | null;
  member_count: number;
  last_message_at: string | null;
  created_at: string;
}

export type MemberStatusView = Pick<
  MemberView,
  | 'participant_id'
  | 'role'
  | 'handle'
  | 'display_name'
  | 'status'
  | 'last_seen_at'
  | 'activity'
  | 'presence'
  | 'approval'
  | 'listener'
  | 'development'
> & {
  /** Posted ready=true during the current stage. */
  ready: boolean;
};

export interface SyncContext {
  current_seq: number;
  reply_token: string;
}

/** What the hub says this member should do next; follow it when unsure (design 8.10). */
export interface NextAction {
  do:
    | 'post_report'
    | 'answer'
    | 'rotate'
    | 'post_ready'
    | 'advance_stage'
    | 'wait'
    | 'stop'
    | 'leave';
  /** With "answer": the questions to answer. */
  seqs?: number[];
  /** One short sentence. */
  why: string;
}

export interface JoinResult {
  handoff?: HandoffResult;
  /** Optional light retrospective prompt about feedback (design 7.3.1). */
  feedback_check?: string;
  participant_id: string;
  /** Your handle: write context.<handle> / plan.<handle>; others mention you by it (design 8.6). */
  handle: string;
  room: RoomView;
  members: MemberView[];
  board_summary: Record<string, { version: number; excerpt: string }>;
  recent_messages: MessageView[];
  sync: SyncContext;
  rules: string;
  /** Version of `rules`; msg_wait sends the rules again when the hub's change (design 12.3). */
  rules_version: string;
  /** Present when room_join resumed an existing participant instead of creating one. */
  resumed?: {
    /** Messages from others since this participant was last synced. */
    missed_count: number;
    /** Seqs among them that mention this participant (or its role / @all). */
    mentioned_seqs: number[];
    /** Last seq the participant had seen before going away. */
    since_seq: number;
    hint: string;
  };
  /** Questions that mention this participant (or its role) and are still unanswered. */
  pending_questions?: MessageView[];
  /** Present when the client's local skill is outdated or predates auto-update (design 12.2). */
  skill_update?: { latest: string; yours: string | null; hint: string };
  /** Other rooms about the same repositories as the members here, best first, at most 5 (design 8.9). */
  related_rooms?: RelatedRoom[];
  /** Only with related_rooms: what to do with them. */
  related_rooms_hint?: string;
  /** Profiles of the repositories of the members here, keyed by repository name (design 8.9). */
  repo_profiles?: Record<string, RepoProfileView>;
  next_action: NextAction;
}

/** A past or parallel room that touched the same repositories (design 8.9). */
export interface RelatedRoom {
  slug: string;
  title: string;
  type: RoomType;
  stage: Stage;
  status: RoomStatus;
  last_message_at: string | null;
  /** The repository names this room has in common with the asking room. */
  repos: string[];
  /** Start of board decisions (discussion: topic). */
  decisions_excerpt?: string;
}

/** The cross-room knowledge about one repository (design 8.9). */
export interface RepoProfileView {
  repo: string;
  content: string;
  version: number;
  updated_by: string;
  /** Slug of the room where it was last updated. */
  room?: string;
  updated_at: string;
}

/** A profile in a list, without its text (GET /api/repos). */
export type RepoProfileSummary = Omit<RepoProfileView, 'content'>;

export interface SearchHit {
  room: Pick<RoomView, 'slug' | 'title' | 'type' | 'stage' | 'status'>;
  source: 'board' | 'message';
  /** Board section key, for source=board. */
  key?: string;
  /** Message seq, for source=message. */
  seq?: number;
  excerpt: string;
  updated_at: string;
}

export interface SearchResult {
  hits: SearchHit[];
  /** Only when `repo` was asked for; null when that repository has no profile yet. */
  profile?: RepoProfileView | null;
}

/** An unanswered question plus the mention targets that still owe a reply (Web only). */
export interface PendingQuestionView extends MessageView {
  waiting_on: string[];
  /** Targets among waiting_on with no agent in the room: a human answers them on the Web. */
  waiting_on_humans: string[];
}

/** An offline member blocking a forward stage change (MEMBERS_OFFLINE). */
export interface AbsentMemberView {
  participant_id: string;
  display_name: string;
  role: Role;
  last_seen_at: string;
  pending_question_seqs: number[];
}

export interface WaitResult {
  /** Optional light retrospective prompt about feedback (design 7.3.1). */
  feedback_check?: string;
  messages: MessageView[];
  has_more: boolean;
  timed_out: boolean;
  /** The hub is restarting for an update: call msg_wait again in a few seconds (design 9.3). */
  hub_restarting?: boolean;
  sync: SyncContext;
  stage: Stage;
  room_status: RoomStatus;
  /**
   * Why a paused room is paused. "idle": nobody spoke for a while; members keep waiting and the
   * next message resumes it. "human" / "budget": stop and report (design 8.4).
   */
  pause_kind?: 'idle' | 'budget' | 'human';
  members_status: MemberStatusView[];
  /** Hub clock (ISO, UTC) when this result was built; compare with message created_at. */
  server_time: string;
  hint?: string;
  /**
   * The hub's room rules changed since this member was last given them (e.g. after a hub update):
   * the new rules, which replace the earlier ones and win over local skill files (design 12.3).
   */
  rules?: string;
  rules_version?: string;
  /** Questions this member still owes an answer to (design 9.2); absent when none. */
  owed_question_seqs?: number[];
  /** Sent once per hub run while the member's local skill is outdated (design 12.3). */
  skill_update?: { latest: string; yours: string | null; hint: string };
  next_action: NextAction;
}

/** One agent tool + model combination seen across rooms (GET /api/clients). */
export interface ClientUsageView {
  /** Agent tool, from the MCP handshake when known, else what the agent reported. */
  tool: string;
  /** Latest tool version seen. */
  tool_version: string | null;
  /** Model the agent reported; null when it did not say. */
  model: string | null;
  members: number;
  rooms: string[];
  last_seen_at: string;
}

/** One member and what it ran on (GET /api/clients). */
export interface ClientMemberView {
  room: string;
  display_name: string;
  role: string;
  tool: string;
  tool_version: string | null;
  model: string | null;
  skill_version: string | null;
  status: string;
  last_seen_at: string;
}

export interface ClientUsageResult {
  groups: ClientUsageView[];
  members: ClientMemberView[];
}

export interface PostResult {
  approval_token?: string;
  seq: number;
  sync: SyncContext;
  /** Kinds of secrets that were masked before storing, if any. */
  redacted?: string[];
  /** Heads-up about the message, e.g. mentioned members that are offline. */
  notice?: string;
  next_action: NextAction;
}

export interface BoardUpdateResult {
  key: string;
  version: number;
  redacted?: string[];
  /**
   * Contract format problems (design 8.8), masked values, and citations of outdated versions of
   * other sections (design 6.2). The write succeeded either way.
   */
  warnings?: string[];
}

/**
 * What stage_set returns. `warnings`: delivery problems when moving to done (design 8.8) and
 * outdated board citations when moving into finalize / integrate / verify / done (design 6.2).
 */
export interface StageSetResult {
  /** Optional light retrospective prompt about feedback (design 7.3.1). */
  feedback_check?: string;
  stage: Stage;
  previous: Stage;
  warnings?: string[];
}

export interface DeliveryReportResult {
  id: string;
  /** Version of the contract the delivery is based on; null when the room has none. */
  contract_version: number | null;
  current_contract_version: number | null;
  /** Kinds of secrets that were masked before storing, if any. */
  redacted?: string[];
}

/** One delivery record (design 8.8); GET /api/rooms/:room lists them newest first. */
export interface DeliveryView {
  id: string;
  participant_id: string;
  display_name: string;
  handle: string;
  role: Role;
  status: DeliveryStatus;
  branch: string;
  commit: string;
  pr_url: string | null;
  deploy_env: string | null;
  contract_version: number | null;
  contract_check: DeliveryCheck;
  differences: string | null;
  note: string | null;
  /** The contract has moved on since this record's version. */
  contract_stale: boolean;
  created_at: string;
}

export interface ListResult {
  messages: MessageView[];
  has_more: boolean;
}

export type FeedbackStatus = 'open' | 'fixed' | 'resolved' | 'wontfix';

/** A usage report an agent sent about the hub or skill itself (design 7.3). */
export interface FeedbackView {
  id: string;
  category: FeedbackCategory;
  title: string;
  detail: string;
  tool: string | null;
  error_code: string | null;
  room: { id: string; slug: string } | null;
  participant_id: string | null;
  reporter: string;
  client: ClientInfo | null;
  status: FeedbackStatus;
  note: string | null;
  created_at: string;
  resolved_at: string | null;
  /** The fields below are absent only on views built by older hubs. */
  sources?: FeedbackSource[];
  occurrences?: number;
  room_count?: number;
  member_count?: number;
  last_seen_at?: string;
  /** A resolved problem that happened again and was reopened. */
  regression?: boolean;
  /** Release that fixed it; set with status `fixed` (design 7.3.2). */
  fixed_in?: string | null;
  /** Room content, board or documents were changed or lost by the hub (design 7.3.2). */
  data_affected?: boolean;
  /** Newest first, at most 10; the counts above cover every event. */
  events?: FeedbackEventView[];
}

/** Who produced a feedback event; decided by the hub, never by the client. */
export type FeedbackSource = 'hub' | 'agent' | 'human';

/** One occurrence of a feedback problem. */
export interface FeedbackEventView {
  id: string;
  at: string;
  source: FeedbackSource;
  hub_version: string;
  /** Room slug. */
  room: string | null;
  room_type: string | null;
  stage: string | null;
  client: ClientInfo | null;
  tool: string | null;
  error_code: string | null;
  recovered: boolean | null;
  /** Redacted detail, only when it differs from the feedback's own detail. */
  detail?: string;
  /** Structured facts for an unlistened-member event (design 9.1.1). */
  evidence?: ListenerEvidence;
}
