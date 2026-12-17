import type { AbsentMemberView, ClientInfo, MemberView, MessageView } from '@agentcowork/shared';
import { CONNECT_ROLES } from './connect';

/** Position of `current` in the stage list, for the progress bar. */
export function stageProgress(stages: readonly string[], current: string) {
  const index = Math.max(0, stages.indexOf(current));
  return { index, total: stages.length, done: current === 'done' };
}

/** Short relative time such as "刚刚", "3 分钟前", "2 小时前", or a date. */
export function relativeTime(iso: string | null, now = Date.now()): string {
  if (!iso) return '—';
  const diff = Math.max(0, now - Date.parse(iso));
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return new Date(iso).toLocaleDateString('zh-CN');
}

const ROLE_COLORS = [
  'bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-200',
  'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200',
  'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200',
  'bg-violet-100 text-violet-800 dark:bg-violet-950 dark:text-violet-200',
  'bg-rose-100 text-rose-800 dark:bg-rose-950 dark:text-rose-200',
  'bg-teal-100 text-teal-800 dark:bg-teal-950 dark:text-teal-200',
];

/** Stable badge color per role. */
export function roleColor(role: string): string {
  let h = 0;
  for (const ch of role) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return ROLE_COLORS[h % ROLE_COLORS.length]!;
}

/** Inserts or replaces by seq, keeping ascending order (SSE and history can overlap). */
export function mergeMessages(current: MessageView[], incoming: MessageView[]): MessageView[] {
  const bySeq = new Map(current.map((m) => [m.seq, m]));
  for (const m of incoming) bySeq.set(m.seq, m);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/** Orders board sections the way the design lists them, unknown keys last. */
export function sortBoardKeys(keys: string[]): string[] {
  const order = [
    'summary',
    'requirement',
    'topic',
    'context',
    'contract',
    'plan',
    'decisions',
    'open_questions',
    'todos',
    'bug',
  ];
  const rank = (k: string) => {
    const i = order.indexOf(k.split('.')[0]!);
    return i === -1 ? order.length : i;
  };
  return [...keys].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

export const STAGE_LABELS: Record<string, string> = {
  briefing: '简报',
  research: '调研',
  discuss: '讨论',
  propose: '提方案',
  align: '对齐',
  finalize: '定稿',
  integrate: '联调',
  done: '完成',
  report: '报告',
  investigate: '排查',
  locate: '定位',
  fix: '修复',
  verify: '验证',
};

export const STATUS_LABELS: Record<string, string> = {
  online: '在线',
  waiting: '正在监听',
  offline: '离线',
  left: '已离开',
};

/** Whether a present agent is actually in its loop (design 9.1). */
export const ACTIVITY_LABELS: Record<string, string> = {
  listening: '正在监听',
  working: '处理中',
  idle: '未在监听',
};

/** "3 分钟", "2 小时", "1 天" since an ISO time. */
export function elapsedSince(iso: string, now = Date.now()): string {
  const minutes = Math.max(1, Math.floor((now - Date.parse(iso)) / 60_000));
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时`;
  return `${Math.floor(hours / 24)} 天`;
}

/** How long a member has been away: "离线 12 分钟", "离线 3 小时", "离线 2 天". */
export function offlineFor(lastSeenIso: string, now = Date.now()): string {
  return `离线 ${elapsedSince(lastSeenIso, now)}`;
}

/** Display name for a mention target (participant id or role); roles stay as they are. */
export function targetLabel(
  target: string,
  members: Pick<MemberView, 'participant_id' | 'display_name'>[],
): string {
  return members.find((m) => m.participant_id === target)?.display_name ?? target;
}

/** Confirmation before asking a member to leave the room (design 8.5). */
export function removeConfirmText(
  m: {
    display_name: string;
    status: string;
    activity?: string;
    client?: { name: string } | null;
    last_seen_at: string;
  },
  isHost: boolean,
): string {
  const web = m.client?.name === 'web';
  const state = web
    ? '这是网页上的人工席位。'
    : m.status === 'offline'
      ? `它已${offlineFor(m.last_seen_at)}。`
      : m.activity === 'idle'
        ? `它已 ${elapsedSince(m.last_seen_at)} 没在监听。`
        : '它现在正在房间里工作，会收到通知并停下，回去向本地用户汇报。';
  return [
    `请 ${m.display_name} 离开房间？`,
    state,
    '它的发言和结论板内容都保留；之后它的 agent 用原身份重新加入，就能回来。',
    ...(isHost ? ['它是主持人：离开后房间暂时没有主持人，可以在下方指定新的主持人。'] : []),
  ].join('\n');
}

/** Confirmation text before moving to integrate / verify / done without a test document. */
export function missingTestPlanText(stage: string): string {
  return [
    `结论板还没有测试文档（test_plan），推进到「${STAGE_LABELS[stage] ?? stage}」前应先写好：`,
    '测试范围、环境，按端和联调列出用例（前置条件、步骤、预期）。没有测试角色时由主持人起草。',
    '',
    '仍要跳过测试文档强行推进吗？',
  ].join('\n');
}

/** Stages passed over when moving forward from `from` to `to`; empty for one step or a move back. */
export function skippedStages(stages: string[], from: string, to: string): string[] {
  const i = stages.indexOf(from);
  const j = stages.indexOf(to);
  return i < 0 || j <= i + 1 ? [] : stages.slice(i + 1, j);
}

/** Confirmation text before jumping over several stages at once from the Web. */
export function skipStagesText(skipped: string[], to: string): string {
  const names = skipped.map((s) => `「${STAGE_LABELS[s] ?? s}」`).join('、');
  return [
    `这会跳过 ${names}，直接进入「${STAGE_LABELS[to] ?? to}」。`,
    '跳过的阶段不会补做，成员会按新阶段继续。一般一次只推进一个阶段。',
    '',
    '确认要跳过吗？',
  ].join('\n');
}

/** Confirmation text before moving a stage forward while members are offline. */
export function absentConfirmText(
  stage: string,
  offline: AbsentMemberView[],
  now = Date.now(),
): string {
  const lines = offline.map((m) => {
    const owed = m.pending_question_seqs.length
      ? `，还有 ${m.pending_question_seqs.length} 个点名的问题没回答（#${m.pending_question_seqs.join('、#')}）`
      : '';
    return `· ${m.display_name}（${m.role}）${offlineFor(m.last_seen_at, now)}${owed}`;
  });
  return [
    `以下成员不在线，推进到「${STAGE_LABELS[stage] ?? stage}」后这些成员的意见会缺席：`,
    ...lines,
    '',
    '建议先把没回答的问题记进结论板 open_questions。仍要推进吗？',
  ].join('\n');
}

/**
 * The role a human should speak as when answering a question addressed to `targets` (roles or
 * participant ids): keep the current role if it is one of them, else take the first role target.
 */
export function replyRole(current: string, targets: readonly string[]): string {
  const roles = targets.filter((t) => t !== '@all' && !/^p_/.test(t));
  if (roles.length === 0 || roles.includes(current)) return current;
  return roles[0]!;
}

/** Runs of this many system messages or more collapse into one line in the thread. */
export const NOTICE_RUN = 3;

/** Splits the thread into messages and runs of consecutive system messages worth collapsing. */
export function groupNotices<T extends Pick<MessageView, 'sender_type'>>(
  messages: readonly T[],
): (T | T[])[] {
  const out: (T | T[])[] = [];
  let run: T[] = [];
  const flush = () => {
    if (run.length >= NOTICE_RUN) out.push(run);
    else out.push(...run);
    run = [];
  };
  for (const m of messages) {
    if (m.sender_type === 'system') run.push(m);
    else {
      flush();
      out.push(m);
    }
  }
  flush();
  return out;
}

const BOARD_LABELS: Record<string, string> = {
  summary: '总结',
  requirement: '需求',
  topic: '讨论的问题',
  context: '现状',
  contract: '接口契约',
  plan: '方案',
  decisions: '决定',
  open_questions: '待确认问题',
  todos: '待办',
  test_plan: '测试文档',
  'bug.symptom': '现象',
  'bug.evidence': '证据',
  'bug.root_cause': '根因',
  'bug.fix': '修复',
};

/**
 * Chinese name for a board section key: "context.backend" -> "后端现状", "plan.app" -> "App 方案".
 * Unknown keys stay as they are.
 */
export function boardLabel(key: string): string {
  if (BOARD_LABELS[key]) return BOARD_LABELS[key];
  const dot = key.indexOf('.');
  if (dot === -1) return key;
  const head = BOARD_LABELS[key.slice(0, dot)];
  if (!head) return key;
  // "plan.frontend.mall-web": a later member of the role, named by its repo (design 8.6).
  const [role = '', ...rest] = key.slice(dot + 1).split('.');
  const label = CONNECT_ROLES.find((r) => r.value === role)?.label ?? role;
  const name = /^[A-Za-z]/.test(label) ? `${label} ${head}` : `${label}${head}`;
  return rest.length ? `${name} · ${rest.join('.')}` : name;
}

export const FEEDBACK_CATEGORY_LABELS: Record<string, string> = {
  bug: 'Bug',
  ux: '体验',
  docs: '文档',
  feature: '功能需求',
};

export const FEEDBACK_STATUS_LABELS: Record<string, string> = {
  open: '待处理',
  fixed: '已修复待验证',
  resolved: '已解决',
  wontfix: '不处理',
  all: '全部',
};

/** "claude-code 1.2.3", with " · skill 0.4" appended when the skill version is known. */
export function clientLabel(client: ClientInfo | null): string {
  if (!client) return '';
  const base = [client.name, client.version].filter(Boolean).join(' ');
  const parts = [base, client.model, client.skill_version && `skill ${client.skill_version}`];
  return parts.filter(Boolean).join(' · ');
}

const TOOL_NAMES: [RegExp, string][] = [
  [/^claude/i, 'Claude Code'],
  [/^codex/i, 'Codex'],
  [/^cursor/i, 'Cursor'],
  [/^grok(?:-shell-agentcowork|[- ]build|-cli)?$/i, 'Grok Build'],
  [/^antigravity/i, 'Antigravity'],
  [/^(dsh|deepseek)/i, 'DeepSeek Harness'],
  [/^gemini/i, 'Gemini CLI'],
  [/^pi$/i, 'pi'],
];

/** Display name of an agent tool: "claude-code" → "Claude Code"; unknown names stay as they are. */
export function toolName(name: string): string {
  return TOOL_NAMES.find(([re]) => re.test(name))?.[1] ?? name;
}

/**
 * "Claude Code 2.1.339 · claude-sonnet-4-5": the tool from the MCP handshake when the hub saw one,
 * else what the agent reported, plus the model it reported.
 */
export function toolLabel(client: ClientInfo | null): string {
  if (!client) return '';
  const tool = client.mcp_client?.name ?? client.name;
  const version = client.mcp_client?.version ?? client.version;
  return [[toolName(tool), version].filter(Boolean).join(' '), client.model]
    .filter(Boolean)
    .join(' · ');
}

/** Full sidebar details. Keep the MCP tool/version precedence of the compact label. */
export function memberDetails({ repo, client }: Pick<MemberView, 'repo' | 'client'>): string {
  return [
    repo && `仓库：${repo.name}`,
    repo?.branch && `分支：${repo.branch}`,
    client && `工具：${toolLabel({ ...client, model: undefined })}`,
    client && `模型：${client.model || '未上报'}`,
  ]
    .filter(Boolean)
    .join('\n');
}

/** Room types as shown on the Web: full name and short badge. */
export const ROOM_TYPE_LABELS: Record<string, { name: string; short: string }> = {
  feature: { name: '需求讨论', short: '需求' },
  bug: { name: 'Bug 排查', short: 'Bug' },
  discussion: { name: '问题讨论', short: '讨论' },
};

export function roomTypeName(type: string): string {
  return ROOM_TYPE_LABELS[type]?.name ?? type;
}
