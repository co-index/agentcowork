import type { ApprovalView } from '@agentcowork/shared';
import type { Tone } from '../components/ui/misc';

/**
 * Local development approval as the hub reports it (design 8.3, "本端开发确认"). Shared shape,
 * read defensively: an older hub sends no `approval`, and anything unknown is ignored so such a
 * member shows nothing and nothing is inferred.
 */
type ApprovalState = ApprovalView['state'];
type ApprovalMode = NonNullable<ApprovalView['mode']>;

const STATES: readonly string[] = [
  'required',
  'waiting',
  'approved',
  'deferred',
  'revising',
  'finished',
];
const MODES: readonly string[] = ['primary', 'session', 'subagent'];

export const APPROVAL_MODE_LABELS: Record<ApprovalMode, string> = {
  primary: '主会话开发并临时代守',
  session: '新会话开发',
  subagent: '异步开发子代理',
};

export function approvalOf(m: { approval?: unknown }): ApprovalView | null {
  const a = m.approval as { state?: unknown; mode?: unknown; started?: unknown } | null | undefined;
  if (!a || typeof a.state !== 'string' || !STATES.includes(a.state)) return null;
  const mode =
    typeof a.mode === 'string' && MODES.includes(a.mode) ? (a.mode as ApprovalMode) : undefined;
  return {
    state: a.state as ApprovalState,
    ...(mode ? { mode } : {}),
    ...(typeof a.started === 'boolean' && { started: a.started }),
  };
}

/** True while the seat has no active approval for this round: a reported "developing" is then history. */
export function lacksActiveApproval(m: { approval?: unknown }): boolean {
  const a = approvalOf(m);
  return a !== null && (a.state !== 'approved' || a.started === false);
}

export interface ApprovalInfo {
  state: ApprovalState;
  label: string;
  tone: Tone;
  tip: string;
  /** Muted text after the badge, e.g. what the previous round reached. */
  note?: string;
}

const NOTE =
  '这是 Agent 转述的本地用户选择，不是 Hub 独立核验过的人类确认；它不等于监听、away 或实际开发进度。';

/**
 * The read-only "本端开发确认" line of one seat. Shows only real states: `finished` and unknown or
 * missing data show nothing. There is no approve button: only the seat's own local user answers.
 */
export function approvalInfo(m: { approval?: unknown }): ApprovalInfo | null {
  const a = approvalOf(m);
  if (!a || a.state === 'finished') return null;
  const mode = a.mode ? APPROVAL_MODE_LABELS[a.mode] : null;
  switch (a.state) {
    case 'required':
      return {
        state: a.state,
        label: '待本地确认开发',
        tone: 'orange',
        tip: ['这一端还没向本地用户确认是否开发；确认前不会启动开发或代守。', NOTE].join('\n'),
      };
    case 'waiting':
      return {
        state: a.state,
        label: '正等待开发确认',
        tone: 'orange',
        tip: ['已向本地用户展示范围并等待回答；没有明确回答就不开发、不代守。', NOTE].join('\n'),
      };
    case 'approved':
      return {
        state: a.state,
        label: mode ? `已确认开发 · ${mode}` : '已确认开发',
        tone: 'green',
        tip: [
          mode ? `本地用户选择：${mode}。` : '本地用户已确认开发。',
          '只覆盖本轮已展示的范围；换范围或独立新任务会重新询问。',
          NOTE,
        ].join('\n'),
      };
    case 'deferred':
      return {
        state: a.state,
        label: '暂不开发',
        tone: 'gray',
        tip: ['本地用户选择暂不开发，不再重复追问；之后可以再启动。', NOTE].join('\n'),
      };
    case 'revising':
      return {
        state: a.state,
        label: '调整方案中',
        tone: 'indigo',
        tip: ['本地用户要求先调整方案，讨论后再确认。', NOTE].join('\n'),
      };
  }
}
