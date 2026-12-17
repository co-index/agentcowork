import type { MemberView } from '@agentcowork/shared';
import { elapsedSince } from './format';
import type { Tone } from '../components/ui/misc';

type Listener = NonNullable<MemberView['listener']>;

export interface ListenerInfo {
  state: Listener['state'];
  /** Short visible text, e.g. "子代理代守中 · 5 分钟". */
  label: string;
  tone: Tone;
  /** True only when the hub also sees a hanging wait: a registration alone never counts as listening. */
  listening: boolean;
  tip: string;
}

/**
 * Read defensively: an older hub sends no `listener`, and anything unknown is ignored so an old
 * member keeps its plain foreground / background display.
 */
export function listenerOf(m: { listener?: MemberView['listener'] }): Listener | null {
  const l = m.listener;
  if (!l || typeof l.since !== 'string' || !Number.isFinite(Date.parse(l.since))) return null;
  if (
    l.state !== 'pending' &&
    l.state !== 'guardian' &&
    l.state !== 'interrupted' &&
    l.state !== 'primary'
  )
    return null;
  return l;
}

/**
 * The line that says who is listening for a seat during a temporary hand-off (design 12.5), apart
 * from presence and development. "Listening" is claimed only with a real hanging wait
 * (`activity: 'listening'`, waiting or online): idle, working, waiting for the user or offline members only
 * show that something is registered. Nothing here exposes tickets or tokens.
 */
export function listenerInfo(
  m: {
    listener?: MemberView['listener'];
    presence?: { state?: string };
    activity?: string;
    status: string;
  },
  now = Date.now(),
): ListenerInfo | null {
  const l = listenerOf(m);
  if (!l || m.status === 'left') return null;
  const span = elapsedSince(l.since, now);
  const at = `本轮开始：${new Date(l.since).toLocaleString()}`;
  const real =
    (m.status === 'online' || m.status === 'waiting') &&
    m.activity === 'listening' &&
    m.presence?.state !== 'waiting_for_user';
  // The primary session listening for itself is the default: the presence line already says
  // whether it listens, so only a hand-off (pending, guardian, interrupted) gets its own line.
  if (l.state === 'primary') return null;
  if (l.state === 'pending') {
    return {
      state: l.state,
      label: `等待接管 · ${span}`,
      tone: 'orange',
      listening: false,
      tip: [
        '主会话已发起交接，代守代理还没接手并开始等待；这期间不算有人代守。',
        '超过一分钟没有接手，主会话应接回继续监听。',
        at,
      ].join('\n'),
    };
  }
  if (l.state === 'guardian') {
    if (real) {
      return {
        state: l.state,
        label: `子代理代守中 · ${span}`,
        tone: 'blue',
        listening: true,
        tip: [
          '主会话正在开发，临时子代理在房间里等待；只读消息和结论板、发言和回答，不改板、不决策。',
          at,
        ].join('\n'),
      };
    }
    return {
      state: l.state,
      label: `代守已登记，未在等待 · ${span}`,
      tone: 'orange',
      listening: false,
      tip: [
        '登记了子代理代守，但 Hub 没有看到它正在等待，不能当作有人在听。',
        m.status === 'offline'
          ? '成员已离线。'
          : m.activity === 'idle'
            ? '成员已停止监听。'
            : '成员最近有活动，但没有挂起的等待。',
        at,
      ].join('\n'),
    };
  }
  return {
    state: l.state,
    label: `代守中断 · ${span}`,
    tone: 'red',
    listening: false,
    tip: [
      '代守代理没有在等待。主会话需要接回补读消息，再继续监听。',
      '补读覆盖交接期间的全部消息，并检查待答问题。',
      at,
    ].join('\n'),
  };
}
