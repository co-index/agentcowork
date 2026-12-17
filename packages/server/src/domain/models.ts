import { QUOTE_REASON_MAX, quoteUntrusted, singleLineOr } from '../security/untrusted.js';
import type { DevelopmentProgress } from './development.js';
import type {
  ApprovalView,
  ClientInfo,
  DeliveryCheck,
  DeliveryStatus,
  Evidence,
  ListenerEvidence,
  FeedbackCategory,
  FeedbackSource,
  FeedbackStatus,
  MessageKind,
  ParticipantStatus,
  BasedOn,
  RepoInfo,
  Role,
  RoomStatus,
  RoomType,
  SenderType,
  Stage,
} from '@agentcowork/shared';

/** Internal entities (camelCase, epoch-ms timestamps). Wire shapes live in services/views.ts. */

export interface Room {
  id: string;
  slug: string;
  title: string;
  type: RoomType;
  stage: Stage;
  status: RoomStatus;
  hostParticipantId: string | null;
  createdBy: string;
  settings: Record<string, unknown>;
  stageStartedSeq: number;
  budgetStartSeq: number;
  lastMessageAt: number;
  createdAt: number;
  closedAt: number | null;
}

/** Internal only. Never expose token or session hashes through a member view. */
export interface ListenerLease {
  state: 'primary' | 'pending' | 'guardian';
  generation: number;
  since: number;
  sinceSeq: number;
  primary: string;
  reclaimHash: string;
  ticketHash?: string;
  guardHash?: string;
  guardian?: string;
}

/** Private task state. Only a hash of the current request or task token is stored. */
export interface DevelopmentApproval extends ApprovalView {
  tokenHash?: string;
  started?: boolean;
}

export interface Participant {
  approval?: DevelopmentApproval | null;
  listenerLease?: ListenerLease | null;
  id: string;
  roomId: string;
  userId: string;
  role: Role;
  displayName: string;
  /** The person whose agent this is (room_join owner); null when the agent did not say. */
  owner: string | null;
  /** "frontend", or "frontend.mall-web" for a later member of the same role (design 8.6). */
  handle: string | null;
  repo: RepoInfo | null;
  client: ClientInfo | null;
  status: ParticipantStatus;
  lastSeenAt: number;
  lastSeenSeq: number;
  joinedAt: number;
  leftAt: number | null;
  leaveSummary: string | null;
  /** Version of the room rules this participant was last given; null before it got any. */
  rulesVersion: string | null;
  /** Development progress (design 8.8); null until the member reports any. */
  development: DevelopmentProgress | null;
}

export interface Message {
  id: string;
  roomId: string;
  seq: number;
  senderType: SenderType;
  participantId: string | null;
  userId: string | null;
  senderName: string | null;
  /** Role a human chose when speaking; null for agents and the system. */
  senderRole: string | null;
  kind: MessageKind;
  content: string;
  mentions: string[];
  replyToSeq: number | null;
  evidence: Evidence[];
  ready: boolean;
  createdAt: number;
}

export type NewMessage = Omit<Message, 'seq'>;

export interface BoardSection {
  roomId: string;
  key: string;
  content: string;
  version: number;
  /** participant_id of an agent, or "human:<name>". */
  updatedBy: string;
  updatedAt: number;
  /** Branch/commit the writing agent was on; null for humans or agents without repo info. */
  basedOn: BasedOn | null;
}

export interface ReplyToken {
  tokenHash: string;
  participantId: string;
  roomId: string;
  issuedAtSeq: number;
  expiresAt: number;
  consumedAt: number | null;
}

export interface Feedback {
  id: string;
  category: FeedbackCategory;
  title: string;
  detail: string;
  tool: string | null;
  errorCode: string | null;
  roomId: string | null;
  participantId: string | null;
  userId: string;
  reporter: string;
  client: ClientInfo | null;
  status: FeedbackStatus;
  note: string | null;
  createdAt: number;
  resolvedAt: number | null;
  /** Stable key of the problem; null on rows from before aggregation (they never merge). */
  fingerprint: string | null;
  /** When the newest event happened; null on old rows (use createdAt). */
  lastSeenAt: number | null;
  /** A resolved problem that came back and was reopened. */
  regression: boolean;
  /** Release that fixed it; kept after the status changes again (design 7.3.2). */
  fixedIn: string | null;
  /** Any event reported room content, board or documents changed or lost; never cleared. */
  dataAffected: boolean;
}

/** One occurrence of a feedback problem (design 7.3.1). */
export interface FeedbackEvent {
  id: string;
  feedbackId: string;
  at: number;
  source: FeedbackSource;
  userId: string;
  hubVersion: string;
  roomId: string | null;
  roomType: string | null;
  stage: string | null;
  participantId: string | null;
  client: ClientInfo | null;
  tool: string | null;
  errorCode: string | null;
  recovered: boolean | null;
  evidence?: ListenerEvidence | null;
  /** Redacted detail, kept only when it differs from the feedback's own. */
  detail: string | null;
}

/** One delivery_report (design 8.8). */
export interface Delivery {
  id: string;
  roomId: string;
  participantId: string;
  status: DeliveryStatus;
  branch: string;
  commit: string;
  prUrl: string | null;
  deployEnv: string | null;
  contractVersion: number | null;
  contractCheck: DeliveryCheck;
  differences: string | null;
  note: string | null;
  createdAt: number;
}

/** Cross-room knowledge about one repository (design 8.9). */
export interface RepoProfile {
  repo: string;
  content: string;
  version: number;
  /** Display name of the member (or "<name> (human)") that wrote this version. */
  updatedBy: string;
  /** Room the last update came from, if any. */
  roomId: string | null;
  updatedAt: number;
}

/** One search match before it gets an excerpt; `text` is the full matched content. */
export interface SearchMatch {
  room: Room;
  source: 'board' | 'message';
  key: string | null;
  seq: number | null;
  text: string;
  updatedAt: number;
}

/** Who is calling: resolved from the Bearer token by an AuthProvider. */
export interface Principal {
  userId: string;
  name: string;
  scope: 'host' | 'personal';
  /** AGENTCOWORK_AUTH=optional only: true when the request carried no token (design 11.4). */
  anonymous?: boolean;
}

/** client.name of the seat a human gets when creating a room in the Web UI (no agent behind it). */
export const WEB_CLIENT = 'web';

/** Mention that addresses every participant. */
export const BROADCAST = '@all';

/** The creator's seat of a Web-created room: a human at a browser, no agent behind it. */
export function isWebSeat(participant: Pick<Participant, 'client'>): boolean {
  return participant.client?.name === WEB_CLIENT;
}

/** Trimmed, and without trailing slashes for paths: "web/ " and "web" are the same repository. */
function normalizeRepoField(value: string | undefined): string {
  return (value ?? '').trim().replace(/[\\/]+$/, '');
}

/** Same checkout: worktree when both know it, else repository name, else both unspecified. */
export function sameRepo(a: RepoInfo | null, b: RepoInfo | null): boolean {
  if (!a || !b) return !a && !b;
  const wa = normalizeRepoField(a.worktree);
  const wb = normalizeRepoField(b.worktree);
  if (wa && wb) return wa === wb;
  return normalizeRepoField(a.name) === normalizeRepoField(b.name);
}

/** "@backend" -> "backend", "all" / "@all" -> "@all"; trims and drops duplicates. */
export function normalizeMentions(mentions: readonly string[]): string[] {
  const out = mentions
    .map((m) => m.trim())
    .map((m) => (m === BROADCAST || m === 'all' ? BROADCAST : m.replace(/^@+/, '')))
    .filter((m) => m.length > 0);
  return [...new Set(out)];
}

/**
 * An informational system message (join, leave, board update): not addressed to "@all".
 * It neither makes a post stale nor wakes waiting agents (design 8.2).
 */
/** leaveSummary of a member a human removed on the Web: "Removed by Alice (human)." */
export const REMOVED_PREFIX = 'Removed by ';

export function removedNotice(p: Pick<Participant, 'status' | 'leaveSummary'>): string | undefined {
  if (p.status !== 'left' || !p.leaveSummary?.startsWith(REMOVED_PREFIX)) return undefined;
  return (
    `${quoteUntrusted(p.leaveSummary, QUOTE_REASON_MAX)} Stop: do not post or wait any more, and do not room_join again on your own. ` +
    'Return to your local user (report status done, "Why I stopped: removed from the room") and say who removed ' +
    'you. If your local user wants you back, room_join with your participant_id and you are a member again.'
  );
}

export function isNotice(message: Pick<Message, 'senderType' | 'mentions'>): boolean {
  return message.senderType === 'system' && !message.mentions.includes(BROADCAST);
}

/** True if `message` mentions the participant directly, by role, or via "@all". */
export function mentions(message: Message, participant: Participant): boolean {
  return message.mentions.some((m) => m === BROADCAST || targets(m, participant));
}

/** The participant's handle; rows from before handles existed use the role. */
export function handleOf(p: Pick<Participant, 'handle' | 'role'>): string {
  return p.handle ?? p.role;
}

/** Whether a mention target (participant id, role or handle) addresses this participant. */
export function targets(target: string, p: Participant): boolean {
  return target === p.id || target === p.role || target === handleOf(p);
}

/**
 * Handle for a new member (design 8.6): the role for its first member, `<role>.<repo>` (or the
 * name when there is no repo) for later ones, made unique with -2, -3.
 */
export function assignHandle(
  role: string,
  label: string,
  existing: readonly Pick<Participant, 'handle' | 'role'>[],
): string {
  const taken = new Set(existing.map(handleOf));
  if (!taken.has(role)) return role;
  const slug =
    label
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'member';
  const base = `${role}.${slug}`;
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

/** Who performs a write: an agent through its participant, or a human through the Web UI. */
export type Actor =
  | { kind: 'agent'; principal: Principal; participant: Participant }
  | { kind: 'human'; principal: Principal; name: string };

export function actorLabel(actor: Actor): string {
  return actor.kind === 'agent'
    ? actor.participant.displayName
    : `${humanName(actor.name)} (human)`;
}

export function actorRef(actor: Actor): string {
  return actor.kind === 'agent' ? actor.participant.id : `human:${humanName(actor.name)}`;
}

/** A name typed on the Web, flattened like other short fields (design 10.2). */
export function humanName(name: string | null | undefined, fallback = 'Human'): string {
  return singleLineOr(name, fallback);
}
