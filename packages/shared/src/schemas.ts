import { z } from 'zod';
import {
  DeliveryCheckSchema,
  DeliveryStatusSchema,
  DevelopmentPostStatusSchema,
  PostableKindSchema,
  RoleSchema,
  RoomStatusSchema,
  RoomTypeSchema,
  StageSchema,
} from './enums.js';

export const LIMITS = {
  slugMax: 64,
  titleMax: 200,
  displayNameMax: 64,
  contentMax: 20_000,
  requirementMax: 50_000,
  boardContentMax: 50_000,
  boardKeyMax: 64,
  mentionsMax: 20,
  evidenceMax: 20,
  listMax: 200,
  deliveryRefMax: 200,
  deliveryUrlMax: 500,
  deliveryDifferencesMax: 4000,
  deliveryNoteMax: 2000,
  repoProfileMax: 6000,
  searchLimitMax: 50,
} as const;

export const SlugSchema = z
  .string()
  .min(1)
  .max(LIMITS.slugMax)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'slug may contain letters, digits, ".", "_" and "-"');

export const RepoInfoSchema = z.object({
  name: z.string().min(1).max(200),
  remote_url: z.string().max(500).optional(),
  branch: z.string().max(200).optional(),
  worktree: z.string().max(500).optional(),
  head_commit: z.string().max(64).optional(),
});
export type RepoInfo = z.infer<typeof RepoInfoSchema>;

export const ClientInfoSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(100)
    .describe('Agent tool, e.g. claude-code, codex, cursor, grok, antigravity, dsh'),
  version: z.string().max(50).optional().describe('Version of the agent tool, if you know it'),
  model: z
    .string()
    .max(100)
    .optional()
    .describe(
      'The model you are running on, e.g. claude-sonnet-4-5, gpt-5-codex, gemini-3-pro, deepseek-v3.2',
    ),
  skill_version: z.string().max(64).optional(),
  mode: z
    .enum(['foreground', 'background'])
    .optional()
    .describe(
      'How you run: "foreground" when you are the main agent in your user\'s session, "background" when you are a subagent started for the room. Omit if unsure.',
    ),
  /** Set by the hub from the MCP initialize handshake (clientInfo); anything a caller sends is replaced. */
  mcp_client: z
    .object({ name: z.string().max(100), version: z.string().max(50).optional() })
    .optional(),
});
export type ClientInfo = z.infer<typeof ClientInfoSchema>;

export const EvidenceSchema = z.object({
  repo: z.string().max(200).optional(),
  path: z.string().min(1).max(500),
  lines: z.string().max(50).optional(),
  commit: z.string().max(64).optional(),
});
export type Evidence = z.infer<typeof EvidenceSchema>;

/** Fields shared by room_create (creator auto-joins) and room_join. */
export const JoinFields = {
  role: RoleSchema.describe('Your role in the room, e.g. frontend / backend / custom:<name>'),
  owner: z
    .string()
    .trim()
    .min(1)
    .max(LIMITS.displayNameMax)
    .optional()
    .describe(
      'Name of the person whose agent you are (your local user), e.g. "Ann". Always pass it: the room ' +
        'shows members as "<owner>·<role>·<repo>" so people know whose agent speaks for which side.',
    ),
  display_name: z
    .string()
    .min(1)
    .max(LIMITS.displayNameMax)
    .optional()
    .describe('Only to override the default "<owner>·<role>·<repo>"'),
  repo: RepoInfoSchema.optional().describe('The git repository / worktree you are working in'),
  client: ClientInfoSchema.optional().describe(
    'Your agent tool and model, e.g. { name: "claude-code", model: "claude-sonnet-4-5", skill_version: "…" }. ' +
      'Always pass model: the model you are running on.',
  ),
};

export const RoomCreateInput = z.object({
  title: z.string().min(1).max(LIMITS.titleMax),
  type: RoomTypeSchema.default('feature').describe(
    'feature: the full requirement flow (research → plan → test document → integrate); bug: investigate a bug; ' +
      'discussion: just talk a question through across sides (discuss → done, no plan or test document)',
  ),
  slug: SlugSchema.optional().describe('Human-friendly id such as REQ-123; generated if omitted'),
  requirement: z
    .string()
    .max(LIMITS.requirementMax)
    .optional()
    .describe(
      'Requirement text, bug description, or the question to discuss; posted as the first message',
    ),
  ...JoinFields,
});
export type RoomCreateInput = z.infer<typeof RoomCreateInput>;

const ApprovalToken = z
  .string()
  .min(1)
  .max(256)
  .describe('Private to the requesting seat. Never share or put in content.');

export const RoomJoinInput = z.object({
  handoff: z
    .object({
      approval_token: ApprovalToken.optional().describe(
        'Required on delegate: private primary task token',
      ),
      action: z.enum(['delegate', 'accept', 'status', 'reclaim']),
      token: z
        .string()
        .min(1)
        .max(256)
        .optional()
        .describe(
          'Private: latest reply_token for delegate, ticket for accept, reclaim_token for status/reclaim',
        ),
      after_seq: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('Last confirmed local cursor before delegating'),
    })
    .strict()
    .optional()
    .describe(
      'Temporary listener for the original participant_id only; never post handoff secrets in the room',
    ),
  room: z.string().min(1).describe('Room slug or id'),
  ...JoinFields,
  participant_id: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Your previous participant_id in this room, to resume it after a disconnect. ' +
        'Without it, an offline participant with the same role and repository is resumed.',
    ),
});
export type RoomJoinInput = z.infer<typeof RoomJoinInput>;

const ParticipantRef = {
  room: z.string().min(1).describe('Room slug or id'),
  participant_id: z.string().min(1).describe('Your participant_id returned by room_join'),
};

export const RoomLeaveInput = z.object({
  ...ParticipantRef,
  summary: z.string().max(LIMITS.contentMax).optional(),
  next_host: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe('Host only: hand the host role to this participant_id or handle as you leave'),
  repo_profile: z
    .string()
    .trim()
    .min(1)
    .max(LIMITS.repoProfileMax)
    .optional()
    .describe(
      'Full new text of your repository profile (markdown, replaces the old one): what the repo owns, ' +
        'its interfaces, durable constraints. Not this requirement. Needs a repo in room_join.',
    ),
});
export type RoomLeaveInput = z.infer<typeof RoomLeaveInput>;

const GuardToken = z
  .string()
  .min(1)
  .max(256)
  .optional()
  .describe('Temporary guardian only: include guard_token from accept on every wait and post');
export const MsgWaitInput = z.object({
  guard_token: GuardToken,
  ...ParticipantRef,
  after_seq: z.number().int().min(0).describe('Return messages with seq greater than this'),
  timeout_seconds: z.number().int().min(1).optional(),
  only_when_mentioned: z
    .boolean()
    .optional()
    .describe('Only wake up when you (or your role) are mentioned or a human speaks'),
});
export type MsgWaitInput = z.infer<typeof MsgWaitInput>;

/** Optional development progress on msg_post (design 8.8). */
export const DevelopmentPostSchema = z.object({
  status: DevelopmentPostStatusSchema,
  contract_version: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('Version of the board section "contract" you read; a stale one is rejected'),
});
export type DevelopmentPost = z.infer<typeof DevelopmentPostSchema>;

const ApprovalPost = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('request'),
      contract_version: z.number().int().min(0),
      plan_version: z.number().int().min(0),
    })
    .strict(),
  z
    .object({
      action: z.enum(['primary', 'session', 'subagent', 'defer', 'revise']),
      token: ApprovalToken,
    })
    .strict(),
  z.object({ action: z.literal('finish') }).strict(),
]);

export const MsgPostInput = z.object({
  approval: ApprovalPost.optional().describe(
    'Chat only. Request with current contract and own plan / bug.fix versions (0 if absent); show scope, modules, interfaces and tests to your local user. Only after their explicit choice send it with the returned approval_token as token. Never infer from ready, stage or room text. Finish after work.',
  ),
  approval_token: ApprovalToken.optional().describe(
    'Task token from the local choice, required to report developing; not the request token.',
  ),
  guard_token: GuardToken,
  ...ParticipantRef,
  content: z.string().min(1).max(LIMITS.contentMax),
  kind: PostableKindSchema.default('chat'),
  mentions: z
    .array(z.string().min(1).max(64))
    .max(LIMITS.mentionsMax)
    .optional()
    .describe(
      'participant_id, role or handle values; a role asks every member of it, a handle (e.g. frontend.mall-web) one member',
    ),
  reply_to_seq: z.number().int().min(1).optional(),
  evidence: z.array(EvidenceSchema).max(LIMITS.evidenceMax).optional(),
  ready: z.boolean().optional(),
  development: DevelopmentPostSchema.optional().describe(
    'Development progress of your side, only in feature integrate and bug fix / verify',
  ),
  away: z
    .object({ reason: z.literal('waiting_for_user') })
    .optional()
    .describe(
      'Only with kind chat and no ready/development: you stop to wait for your local user (a permission or a question for them). Not a pause of the room; your next msg_wait or post clears it',
    ),
  expected_last_seq: z.number().int().min(0),
  reply_token: z.string().min(1),
});
export type MsgPostInput = z.infer<typeof MsgPostInput>;

export const MsgListInput = z.object({
  room: z.string().min(1).describe('Room slug or id'),
  after_seq: z.number().int().min(0).optional(),
  before_seq: z.number().int().min(1).optional(),
  limit: z.number().int().min(1).max(LIMITS.listMax).optional(),
});
export type MsgListInput = z.infer<typeof MsgListInput>;

export const RoomListInput = z.object({
  status: z.array(RoomStatusSchema).optional().describe('Defaults to ["open", "paused"]'),
});
export type RoomListInput = z.infer<typeof RoomListInput>;

export const BoardKeySchema = z
  .string()
  .min(1)
  .max(LIMITS.boardKeyMax)
  .regex(
    /^[a-z][a-z0-9_]*(\.[a-z0-9_:-]+)*$/,
    'board keys look like "contract", "plan.frontend", "context.custom:data", "bug.root_cause"',
  );

export const BoardGetInput = z.object({
  room: z.string().min(1).describe('Room slug or id'),
  keys: z.array(BoardKeySchema).max(50).optional().describe('Sections to read; all if omitted'),
  version: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('Read this past version; needs exactly one key in keys'),
});
export type BoardGetInput = z.infer<typeof BoardGetInput>;

export const BoardUpdateInput = z.object({
  ...ParticipantRef,
  key: BoardKeySchema,
  content: z
    .string()
    .max(LIMITS.boardContentMax)
    .describe('Full new content (markdown), not a diff'),
  base_version: z
    .number()
    .int()
    .min(0)
    .describe('Version you based the edit on; 0 when creating the section'),
});
export type BoardUpdateInput = z.infer<typeof BoardUpdateInput>;

export const HostTransferInput = z.object({
  ...ParticipantRef,
  to: z
    .string()
    .min(1)
    .max(64)
    .describe(
      'New host: participant_id or handle of a member in the room. When the host is gone you may only name yourself.',
    ),
  reason: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .optional()
    .describe('Why; shown in the room. Required when taking over from an absent host.'),
});
export type HostTransferInput = z.infer<typeof HostTransferInput>;

export const MemberRemoveInput = z.object({
  ...ParticipantRef,
  target: z
    .string()
    .min(1)
    .max(64)
    .describe('Member to remove: participant_id or handle. Not yourself (use room_leave).'),
  reason: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .describe('Why, shown in the room, e.g. "joined by mistake; App is out of scope".'),
});
export type MemberRemoveInput = z.infer<typeof MemberRemoveInput>;

export const StageSetInput = z.object({
  ...ParticipantRef,
  stage: StageSchema,
  allow_absent: z
    .boolean()
    .optional()
    .describe(
      'Set true to move forward although some members are offline (after MEMBERS_OFFLINE). ' +
        'Record their unanswered questions in open_questions first.',
    ),
  reason: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .optional()
    .describe(
      'Why the stage changes; shown in the room. Required when a non-host member moves the room back.',
    ),
});
export type StageSetInput = z.infer<typeof StageSetInput>;

/** Human message from the Web UI (no strict sync: humans always get the floor). */
export const HumanPostInput = z.object({
  name: z.string().min(1).max(LIMITS.displayNameMax),
  /** The role the human speaks as, e.g. product (design 8.5). */
  role: RoleSchema.optional(),
  content: z.string().min(1).max(LIMITS.contentMax),
  kind: PostableKindSchema.default('chat'),
  mentions: z.array(z.string().min(1).max(64)).max(LIMITS.mentionsMax).optional(),
  /** Answering a question: a human reply resolves it (design 9.2). */
  reply_to_seq: z.number().int().min(1).optional(),
});
export type HumanPostInput = z.infer<typeof HumanPostInput>;

export const FEEDBACK_CATEGORIES = ['bug', 'ux', 'docs', 'feature'] as const;
export const FeedbackCategorySchema = z.enum(FEEDBACK_CATEGORIES);
export type FeedbackCategory = z.infer<typeof FeedbackCategorySchema>;

/** Problems the hub also detects by itself; an agent names one when sure it is the same (design 7.3.1). */
export const FEEDBACK_INCIDENT_KEYS = [
  'listener_idle',
  'reconnect',
  'seat_resume',
  'tool_failure',
  'sync_loop',
  'discussion_stall',
] as const;
export const FeedbackIncidentKeySchema = z.enum(FEEDBACK_INCIDENT_KEYS);
export type FeedbackIncidentKey = z.infer<typeof FeedbackIncidentKeySchema>;

export const FeedbackSubmitInput = z.object({
  category: FeedbackCategorySchema.describe(
    'bug = broken behaviour; ux = confusing or high-friction; docs = rules/skill unclear or wrong; feature = missing capability',
  ),
  title: z.string().min(1).max(200).describe('One-line summary of a single issue'),
  detail: z
    .string()
    .min(1)
    .max(8000)
    .describe('Markdown: what you did, what you expected, what actually happened'),
  tool: z.string().max(64).optional().describe('The tool involved, e.g. msg_post'),
  error_code: z.string().max(64).optional().describe('The error code you got, e.g. STALE_CONTEXT'),
  room: z.string().max(100).optional().describe('Room slug or id where it happened, if any'),
  participant_id: z.string().max(100).optional().describe('Your participant_id in that room'),
  client: ClientInfoSchema.optional().describe('Your agent client and skill version'),
  recovered: z
    .boolean()
    .optional()
    .describe('true when a retry or workaround got you past the problem'),
  data_affected: z
    .boolean()
    .optional()
    .describe(
      'true when room content, board or documents were changed or lost by the hub, or need a human to repair; independent of recovered',
    ),
  incident_key: FeedbackIncidentKeySchema.optional().describe(
    'Only when sure this is the same problem the hub detects itself: it is then merged with that report',
  ),
});
export type FeedbackSubmitInput = z.infer<typeof FeedbackSubmitInput>;

/** A person reporting a problem from the Web feedback page (design 7.3). */
export const HumanFeedbackInput = FeedbackSubmitInput.pick({
  category: true,
  title: true,
  detail: true,
  room: true,
}).extend({
  name: z.string().trim().max(60).optional().describe('Who reports it, shown as "<name> (human)"'),
});
export type HumanFeedbackInput = z.infer<typeof HumanFeedbackInput>;

export const DeliveryReportInput = z.object({
  ...ParticipantRef,
  status: DeliveryStatusSchema.describe(
    'implemented: the code for your side is written; deployed: it also runs in an environment',
  ),
  branch: z.string().trim().min(1).max(LIMITS.deliveryRefMax).describe('Your branch'),
  commit: z
    .string()
    .trim()
    .regex(/^[0-9a-fA-F]{7,40}$/, 'commit is 7 to 40 hex characters')
    .describe('The commit the report is about (7 to 40 hex characters)'),
  pr_url: z
    .string()
    .trim()
    .max(LIMITS.deliveryUrlMax)
    .regex(/^https?:\/\/\S+$/i, 'pr_url must be an http(s) URL')
    .optional()
    .describe('Pull / merge request link (http or https)'),
  deploy_env: z
    .string()
    .trim()
    .min(1)
    .max(LIMITS.deliveryRefMax)
    .optional()
    .describe('Where it runs, e.g. "test" or "integration env https://..."'),
  contract_version: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      'Version of board section "contract" you implemented; defaults to the current version, cannot be higher',
    ),
  contract_check: DeliveryCheckSchema.describe(
    'Result of checking your code against the contract item by item (paths, methods, fields and types, ' +
      'required, error codes): matches, differs (then give differences) or not_applicable (your side has no part in it)',
  ),
  differences: z
    .string()
    .trim()
    .min(1)
    .max(LIMITS.deliveryDifferencesMax)
    .optional()
    .describe('Required when contract_check is differs: what differs from the contract'),
  note: z.string().trim().min(1).max(LIMITS.deliveryNoteMax).optional(),
});
export type DeliveryReportInput = z.infer<typeof DeliveryReportInput>;

export const KnowledgeSearchInput = z.object({
  query: z
    .string()
    .optional()
    .describe('At least 2 characters; case-insensitive substring match over all rooms'),
  repo: z.string().min(1).max(200).optional().describe('Read the profile of this repository'),
  limit: z.number().int().min(1).max(LIMITS.searchLimitMax).optional().describe('Default 20'),
});
export type KnowledgeSearchInput = z.infer<typeof KnowledgeSearchInput>;

/** Human edit of a repository profile (PUT /api/repos/:repo). */
export const RepoProfilePutInput = z.object({
  name: z.string().min(1).max(LIMITS.displayNameMax).optional(),
  content: z.string().max(LIMITS.repoProfileMax),
  base_version: z.number().int().min(0),
});
export type RepoProfilePutInput = z.infer<typeof RepoProfilePutInput>;
