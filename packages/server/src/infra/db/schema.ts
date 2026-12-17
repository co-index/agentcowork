import type {
  BasedOn,
  ClientInfo,
  DeliveryCheck,
  DeliveryStatus,
  Evidence,
  ListenerEvidence,
  RepoInfo,
} from '@agentcowork/shared';
import type { DevelopmentApproval, ListenerLease } from '../../domain/models.js';
import type { DevelopmentProgress } from '../../domain/development.js';
import { index, integer, primaryKey, sqliteTable, text, unique } from 'drizzle-orm/sqlite-core';

// users / access_tokens / room_members arrive in M3.

export const rooms = sqliteTable('rooms', {
  id: text('id').primaryKey(),
  slug: text('slug').notNull().unique(),
  title: text('title').notNull(),
  type: text('type').notNull(),
  stage: text('stage').notNull(),
  status: text('status').notNull(),
  hostParticipantId: text('host_participant_id'),
  createdBy: text('created_by').notNull(),
  settings: text('settings', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
  /** Last seq before the current stage began; per-stage limits and ready count after it. */
  stageStartedSeq: integer('stage_started_seq').notNull().default(0),
  /** Last seq before the message budget was (re)started; reset when a human resumes the room. */
  budgetStartSeq: integer('budget_start_seq').notNull().default(0),
  lastMessageAt: integer('last_message_at').notNull().default(0),
  createdAt: integer('created_at').notNull(),
  closedAt: integer('closed_at'),
});

export const participants = sqliteTable(
  'participants',
  {
    id: text('id').primaryKey(),
    roomId: text('room_id')
      .notNull()
      .references(() => rooms.id),
    userId: text('user_id').notNull(),
    role: text('role').notNull(),
    displayName: text('display_name').notNull(),
    /** The person whose agent this is (design 8.6); null on older rows. */
    owner: text('owner'),
    /** Board key suffix and mention target, unique in the room (design 8.6). Null on old rows: the role. */
    handle: text('handle'),
    repo: text('repo', { mode: 'json' }).$type<RepoInfo>(),
    client: text('client', { mode: 'json' }).$type<ClientInfo>(),
    status: text('status').notNull(),
    lastSeenAt: integer('last_seen_at').notNull(),
    /** Highest seq this participant has been handed a sync for; used to report missed messages. */
    lastSeenSeq: integer('last_seen_seq').notNull().default(0),
    joinedAt: integer('joined_at').notNull(),
    leftAt: integer('left_at'),
    leaveSummary: text('leave_summary'),
    /** RULES_VERSION of the room rules this participant was last given (design 12.3). */
    rulesVersion: text('rules_version'),
    /** Development progress (design 8.8); null until the member reports any. */
    development: text('development', { mode: 'json' }).$type<DevelopmentProgress>(),
    approval: text('approval', { mode: 'json' }).$type<DevelopmentApproval>(),
    listenerLease: text('listener_lease', { mode: 'json' }).$type<ListenerLease>(),
  },
  (t) => [index('participants_room_idx').on(t.roomId)],
);

export const messages = sqliteTable(
  'messages',
  {
    id: text('id').primaryKey(),
    roomId: text('room_id')
      .notNull()
      .references(() => rooms.id),
    seq: integer('seq').notNull(),
    senderType: text('sender_type').notNull(),
    participantId: text('participant_id'),
    userId: text('user_id'),
    /** Display name for human senders (agents are resolved through participant_id). */
    senderName: text('sender_name'),
    /** Role a human chose when speaking (agents: see participants.role). */
    senderRole: text('sender_role'),
    kind: text('kind').notNull(),
    content: text('content').notNull(),
    mentions: text('mentions', { mode: 'json' }).$type<string[]>().notNull(),
    replyToSeq: integer('reply_to_seq'),
    evidence: text('evidence', { mode: 'json' }).$type<Evidence[]>().notNull(),
    ready: integer('ready', { mode: 'boolean' }).notNull(),
    createdAt: integer('created_at').notNull(),
    /** The room's host when the message was stored; null for messages from before this column. */
    hostParticipantId: text('host_participant_id'),
  },
  (t) => [unique('messages_room_seq_uq').on(t.roomId, t.seq)],
);

export const replyTokens = sqliteTable(
  'reply_tokens',
  {
    tokenHash: text('token_hash').notNull(),
    participantId: text('participant_id').notNull(),
    roomId: text('room_id').notNull(),
    issuedAtSeq: integer('issued_at_seq').notNull(),
    expiresAt: integer('expires_at').notNull(),
    consumedAt: integer('consumed_at'),
  },
  (t) => [primaryKey({ columns: [t.tokenHash] }), index('reply_tokens_expiry_idx').on(t.expiresAt)],
);

export const boardSections = sqliteTable(
  'board_sections',
  {
    roomId: text('room_id')
      .notNull()
      .references(() => rooms.id),
    key: text('key').notNull(),
    content: text('content').notNull(),
    version: integer('version').notNull(),
    updatedBy: text('updated_by').notNull(),
    updatedAt: integer('updated_at').notNull(),
    basedOn: text('based_on', { mode: 'json' }).$type<BasedOn>(),
  },
  (t) => [primaryKey({ columns: [t.roomId, t.key] })],
);

export const boardHistory = sqliteTable(
  'board_history',
  {
    roomId: text('room_id').notNull(),
    key: text('key').notNull(),
    version: integer('version').notNull(),
    content: text('content').notNull(),
    updatedBy: text('updated_by').notNull(),
    updatedAt: integer('updated_at').notNull(),
    basedOn: text('based_on', { mode: 'json' }).$type<BasedOn>(),
  },
  (t) => [primaryKey({ columns: [t.roomId, t.key, t.version] })],
);

export const feedback = sqliteTable(
  'feedback',
  {
    id: text('id').primaryKey(),
    category: text('category').notNull(),
    title: text('title').notNull(),
    detail: text('detail').notNull(),
    tool: text('tool'),
    errorCode: text('error_code'),
    roomId: text('room_id'),
    participantId: text('participant_id'),
    userId: text('user_id').notNull(),
    reporter: text('reporter').notNull(),
    client: text('client', { mode: 'json' }).$type<ClientInfo>(),
    status: text('status').notNull().default('open'),
    note: text('note'),
    createdAt: integer('created_at').notNull(),
    resolvedAt: integer('resolved_at'),
    fingerprint: text('fingerprint'),
    lastSeenAt: integer('last_seen_at'),
    regression: integer('regression', { mode: 'boolean' }).notNull().default(false),
    fixedIn: text('fixed_in'),
    dataAffected: integer('data_affected', { mode: 'boolean' }).notNull().default(false),
  },
  (t) => [
    index('feedback_status_created_idx').on(t.status, t.createdAt),
    index('feedback_user_created_idx').on(t.userId, t.createdAt),
    index('feedback_fingerprint_idx').on(t.fingerprint),
  ],
);

/** Every occurrence of a feedback problem; the feedback row is the aggregate (design 7.3.1). */
export const feedbackEvents = sqliteTable(
  'feedback_events',
  {
    id: text('id').primaryKey(),
    feedbackId: text('feedback_id').notNull(),
    at: integer('at').notNull(),
    source: text('source').notNull(),
    userId: text('user_id').notNull(),
    hubVersion: text('hub_version').notNull(),
    roomId: text('room_id'),
    roomType: text('room_type'),
    stage: text('stage'),
    participantId: text('participant_id'),
    client: text('client', { mode: 'json' }).$type<ClientInfo>(),
    tool: text('tool'),
    errorCode: text('error_code'),
    recovered: integer('recovered', { mode: 'boolean' }),
    detail: text('detail'),
    evidence: text('evidence', { mode: 'json' }).$type<ListenerEvidence>(),
  },
  (t) => [
    index('feedback_events_feedback_idx').on(t.feedbackId, t.at),
    index('feedback_events_user_idx').on(t.userId, t.source, t.at),
  ],
);

/** Append-only delivery records (design 8.8); a member's newest row is its current state. */
export const deliveries = sqliteTable(
  'deliveries',
  {
    id: text('id').primaryKey(),
    roomId: text('room_id')
      .notNull()
      .references(() => rooms.id),
    participantId: text('participant_id').notNull(),
    status: text('status').$type<DeliveryStatus>().notNull(),
    branch: text('branch').notNull(),
    commit: text('commit').notNull(),
    prUrl: text('pr_url'),
    deployEnv: text('deploy_env'),
    contractVersion: integer('contract_version'),
    contractCheck: text('contract_check').$type<DeliveryCheck>().notNull(),
    differences: text('differences'),
    note: text('note'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('deliveries_room_idx').on(t.roomId, t.createdAt)],
);

/** One cross-room profile per repository name (design 8.9). */
export const repoProfiles = sqliteTable('repo_profiles', {
  repo: text('repo').primaryKey(),
  content: text('content').notNull(),
  version: integer('version').notNull(),
  updatedBy: text('updated_by').notNull(),
  roomId: text('room_id').references(() => rooms.id),
  updatedAt: integer('updated_at').notNull(),
});

/** MCP sessions seen per UTC day and kind (anonymous / token), for the auth transition (design 11.4). */
export const authSeen = sqliteTable(
  'auth_seen',
  {
    day: text('day').notNull(),
    kind: text('kind').notNull(),
    count: integer('count').notNull(),
  },
  (t) => [primaryKey({ columns: [t.day, t.kind] })],
);
