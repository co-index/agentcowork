import type {
  PresenceView as MemberPresence,
  ListenerEvidence as ListenEvidence,
} from '@agentcowork/shared';
import { elapsedSince } from './format';

/** Read defensively: an old server sends neither the field nor a valid shape. */
export function presenceOf(m: { presence?: MemberPresence }): MemberPresence | null {
  const p = m.presence;
  if (!p || typeof p.since !== 'string' || !Number.isFinite(Date.parse(p.since))) return null;
  if (p.state !== 'renewing' && p.state !== 'interrupted' && p.state !== 'waiting_for_user')
    return null;
  return p;
}

export const PRESENCE_LABELS: Record<MemberPresence['state'], string> = {
  renewing: '等待恢复监听',
  interrupted: '监听异常中断',
  waiting_for_user: '等待用户确认',
};

const PRESENCE_REASONS: Record<'renewing' | 'interrupted', string> = {
  renewing:
    '上一次监听正常结束，Agent 还没开始下一次监听。这段时间无法实时接收消息，恢复后可以补读。',
  interrupted:
    '监听请求被取消，或连接提前断开后未恢复。若一直没有恢复，请在原会话中让 Agent 继续监听。',
};

export interface PresenceInfo {
  /** Main text, e.g. "等待用户确认 · 5 分钟". */
  label: string;
  /** Extra tooltip lines. */
  tips: string[];
  /** Calm state that must not raise alarms, nudges or stall notices. */
  calm: boolean;
  /** Dot override; undefined keeps the activity dot. */
  dot?: 'live' | 'working' | 'idle' | 'away';
  /** Short visible line, shown only for a host that has been away for the user too long. */
  handoff?: string;
}

/**
 * How a member's `presence` changes what the list shows. A hanging wait (activity "listening")
 * wins over any presence. After the quick-idle threshold ("idle") the plain "未在监听" stays, with the
 * reason as detail. Absent presence returns null, so the caller falls back to the old labels.
 */
export function presenceInfo(
  m: {
    presence?: MemberPresence;
    activity?: string;
    status: string;
    handle?: string | null;
    role: string;
  },
  isHost: boolean,
  now = Date.now(),
): PresenceInfo | null {
  const p = presenceOf(m);
  if (!p || m.status === 'offline' || m.status === 'left' || m.activity === 'listening')
    return null;
  const age = Math.max(0, now - Date.parse(p.since));
  const span = age < 60_000 ? `${Math.floor(age / 1000)} 秒` : elapsedSince(p.since, now);
  const times = [
    `开始：${new Date(p.since).toLocaleString()}`,
    p.last_wait_at && `上次监听结束：${new Date(p.last_wait_at).toLocaleString()}`,
  ].filter((x): x is string => !!x);
  if (p.state === 'waiting_for_user') {
    const tips = ['成员在本地等用户确认，不代表断线，也不暂停房间。', ...times];
    let handoff: string | undefined;
    if (p.overdue) {
      tips.push('等待时间较长，可以提醒本地用户处理。');
      if (isHost) {
        handoff = '主持人等待较久，可协商移交主持';
        tips.push('如果主持人阻塞了阶段进度，请与成员协商移交；不会自动移交。');
      }
    }
    return {
      label: `${PRESENCE_LABELS.waiting_for_user} · ${span}`,
      tips,
      calm: true,
      dot: 'away',
      handoff,
    };
  }
  if (m.activity === 'idle') {
    return {
      label: '',
      tips: [`原因：${PRESENCE_LABELS[p.state]}。${PRESENCE_REASONS[p.state]}`, ...times],
      calm: false,
    };
  }
  const switching = p.state === 'renewing' && age < 10_000;
  return {
    label: switching ? '切换监听中' : `${PRESENCE_LABELS[p.state]} · ${span}`,
    dot: switching ? 'live' : p.state === 'interrupted' ? 'idle' : 'working',
    tips: [PRESENCE_REASONS[p.state], ...times],
    calm: false,
  };
}

export const EVIDENCE_REASONS: Record<ListenEvidence['reason'], string> = {
  client_closed: '会话已关闭（无法判断是谁关闭的）',
  interrupted: '监听异常中断',
  not_renewed: '上次监听结束后未恢复',
  offline_before_restart: '部署前已离线',
  not_resumed: 'Hub 重启后没有恢复',
  unknown: '证据不足，原因未知',
};

/** "不足 1 分钟", "12 分钟", "3 小时", "2 天"; null when the span is not computable. */
export function spanLabel(fromIso: string, toIso: string): string | null {
  const ms = Date.parse(toIso) - Date.parse(fromIso);
  if (!Number.isFinite(ms)) return null;
  if (ms < 60_000) return '不足 1 分钟';
  return elapsedSince(fromIso, Date.parse(toIso));
}

/** Readable lines for one event's evidence; an old event has none. */
export function evidenceLines(e: {
  at: string;
  evidence?: Partial<ListenEvidence> | null;
}): string[] {
  const ev = e.evidence;
  if (!ev || typeof ev !== 'object') return [];
  const t = (iso?: string) =>
    iso && Number.isFinite(Date.parse(iso)) ? new Date(iso).toLocaleString() : null;
  const lines: string[] = [];
  lines.push(`原因：${(ev.reason && EVIDENCE_REASONS[ev.reason]) || EVIDENCE_REASONS.unknown}`);
  if (ev.role) lines.push(`席位：${ev.role}`);
  const last = t(ev.last_active_at);
  if (last) lines.push(`最后主动调用：${last}`);
  const closed = t(ev.closed_at);
  if (closed) lines.push(`会话关闭：${closed}`);
  const wait = t(ev.last_wait_at);
  if (wait) lines.push(`上次监听结束：${wait}`);
  const span = ev.since ? spanLabel(ev.since, e.at) : null;
  if (span) lines.push(`观察时长：${span}（自 ${t(ev.since)} 起）`);
  const owed = Array.isArray(ev.owed_seqs) ? ev.owed_seqs : [];
  lines.push(owed.length > 0 ? `待答：${owed.map((s) => `#${s}`).join('、')}` : '待答：无');
  return lines;
}
