import type { FeedbackEventView, FeedbackSource, FeedbackView } from '@agentcowork/shared';
import { useState } from 'react';
import { clientLabel, relativeTime } from '../lib/format';
import { evidenceLines } from '../lib/presence';
import { Button } from './ui/button';
import { Badge, type Tone } from './ui/misc';

export const SOURCE_LABELS: Record<FeedbackSource, string> = {
  hub: 'Hub 自动检测',
  agent: 'Agent 提交',
  human: '人工提交',
};
const SOURCE_TONE: Record<FeedbackSource, Tone> = { hub: 'orange', agent: 'blue', human: 'green' };
export const SOURCE_FILTERS: FeedbackSource[] = ['hub', 'agent', 'human'];
const MAX_EVENTS = 10;

/** Old servers do not send `sources`; an empty list means "unknown", not "none". */
export function sourcesOf(item: FeedbackView): FeedbackSource[] {
  return item.sources ?? [];
}

/** Defensive client-side filter: an old server ignores `?source=` and returns everything. */
export function matchesSource(item: FeedbackView, source: FeedbackSource | ''): boolean {
  if (!source) return true;
  return sourcesOf(item).includes(source);
}

/** Only hub-detected leads are "awaiting analysis"; they are never presented as a confirmed fault. */
export function isAutoDetected(item: FeedbackView): boolean {
  const s = sourcesOf(item);
  return s.length > 0 && s.every((x) => x === 'hub');
}

export function isRegression(item: FeedbackView): boolean {
  return item.regression === true && item.status === 'open';
}

/** Newest first, capped; does not mutate the input. */
export function recentEvents(events: FeedbackEventView[] | undefined): FeedbackEventView[] {
  return [...(events ?? [])].sort((a, b) => b.at.localeCompare(a.at)).slice(0, MAX_EVENTS);
}

/** Distinct non-empty details with how often each appeared. */
export function distinctDetails(
  events: FeedbackEventView[] | undefined,
): { detail: string; count: number }[] {
  const map = new Map<string, number>();
  for (const e of events ?? []) {
    const d = e.detail?.trim();
    if (d) map.set(d, (map.get(d) ?? 0) + 1);
  }
  return [...map].map(([detail, count]) => ({ detail, count }));
}

export function recoveredLabel(r: boolean | null): string {
  return r === true ? '已恢复' : r === false ? '未恢复' : '恢复情况未知';
}

const DAY_MS = 86_400_000;

/** Every recent event says the agent got past it; says nothing about whether the hub is fixed. */
export function allRecovered(item: FeedbackView): boolean {
  const events = item.events ?? [];
  return events.length > 0 && events.every((e) => e.recovered === true);
}

/** "已修复 · v0.15.0 · 待验证" plus days without a new event; empty unless the status is fixed. */
export function fixedSummary(item: FeedbackView, now = Date.now()): string[] {
  if (item.status !== 'fixed') return [];
  const out = [`已修复${item.fixed_in ? ` · v${item.fixed_in}` : ''} · 待验证`];
  const fixedAt = item.resolved_at ? Date.parse(item.resolved_at) : NaN;
  const lastSeen = item.last_seen_at ? Date.parse(item.last_seen_at) : NaN;
  if (!Number.isNaN(fixedAt) && !(lastSeen > fixedAt)) {
    out.push(`修复后 ${Math.max(0, Math.floor((now - fixedAt) / DAY_MS))} 天未再出现`);
  }
  return out;
}

export function SourceBadges({ item }: { item: FeedbackView }) {
  const sources = sourcesOf(item);
  return (
    <>
      {sources.map((s) => (
        <Badge key={s} tone={SOURCE_TONE[s] ?? 'gray'}>
          {SOURCE_LABELS[s] ?? s}
        </Badge>
      ))}
      {item.status === 'open' && isAutoDetected(item) && <Badge tone="gray">待分析</Badge>}
      {isRegression(item) && <Badge tone="red">疑似回归</Badge>}
      {item.data_affected === true && (
        <Badge tone="red" title="讨论内容、结论板或文档可能被改动，请到相关房间核对">
          数据受影响
        </Badge>
      )}
      {allRecovered(item) && (
        <Badge tone="gray" title="Agent 已能继续工作，不代表问题已修复">
          运行已恢复
        </Badge>
      )}
    </>
  );
}

/** Occurrence statistics; renders nothing for feedback from an old server. */
export function FeedbackStats({ item }: { item: FeedbackView }) {
  const parts: string[] = fixedSummary(item);
  if (item.occurrences !== undefined) parts.push(`发生 ${item.occurrences} 次`);
  if (item.room_count !== undefined && item.occurrences !== undefined)
    parts.push(`${item.room_count} 个房间`);
  if (item.member_count !== undefined && item.occurrences !== undefined)
    parts.push(`${item.member_count} 个席位`);
  if (parts.length === 0) return null;
  const showLast = item.last_seen_at && item.last_seen_at !== item.created_at;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-label-3">
      {parts.map((p) => (
        <span key={p}>{p}</span>
      ))}
      <span>首次 {relativeTime(item.created_at)}</span>
      {showLast && <span>最近 {relativeTime(item.last_seen_at ?? null)}</span>}
    </div>
  );
}

/** The id is selectable text; the button is a convenience that may fail silently. */
function CopyId({ id }: { id: string }) {
  const [hint, setHint] = useState('');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(id);
      setHint('已复制');
    } catch {
      setHint('请手动选中复制');
    }
  };
  return (
    <span className="inline-flex max-w-full flex-wrap items-center gap-1.5">
      <code className="max-w-full select-all font-mono text-[12px] break-all">{id}</code>
      <Button size="sm" variant="plain" onClick={() => void copy()} aria-label="复制诊断编号">
        复制
      </Button>
      {hint && <span className="text-[12px] text-label-3">{hint}</span>}
    </span>
  );
}

function EventRow({ e }: { e: FeedbackEventView }) {
  const evidence = evidenceLines(e);
  const client = clientLabel(e.client);
  const meta = [
    SOURCE_LABELS[e.source] ?? e.source,
    e.hub_version && `Hub ${e.hub_version}`,
    e.room_type,
    e.stage,
    client,
    e.client?.mode === 'foreground' ? '前台' : e.client?.mode === 'background' ? '后台' : null,
    e.tool,
    e.error_code,
    recoveredLabel(e.recovered),
  ].filter(Boolean);
  return (
    <li className="space-y-1 border-l-2 border-separator pl-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-label-2">
        <time dateTime={e.at} title={e.at}>
          {new Date(e.at).toLocaleString()}
        </time>
        {e.room && (
          <a
            href={`#/rooms/${encodeURIComponent(e.room)}`}
            className="min-w-0 break-all font-mono text-accent hover:underline"
          >
            {e.room}
          </a>
        )}
        <span className="min-w-0 break-words text-label-3">{meta.join(' · ')}</span>
      </div>
      {evidence.length > 0 && (
        <ul
          aria-label="未监听证据"
          className="space-y-0.5 text-[12px] break-words text-label-2 [overflow-wrap:anywhere]"
        >
          {evidence.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
      <div className="text-[12px] text-label-3">
        {e.id.startsWith('legacy_') ? (
          '历史记录，无诊断编号'
        ) : (
          <>
            诊断编号 <CopyId id={e.id} />
          </>
        )}
      </div>
    </li>
  );
}

export function FeedbackEvents({ item }: { item: FeedbackView }) {
  const events = recentEvents(item.events);
  if (events.length === 0) return null;
  const details = distinctDetails(item.events);
  const total = item.occurrences ?? item.events?.length ?? 0;
  return (
    <section className="space-y-2" aria-label="最近事件">
      <h4 className="text-[13px] font-semibold">
        最近事件{total > events.length ? `（最近 ${events.length} / ${total} 条）` : ''}
      </h4>
      <ul className="space-y-2">
        {events.map((e) => (
          <EventRow key={e.id} e={e} />
        ))}
      </ul>
      {details.length > 0 && (
        <div className="space-y-1">
          <h4 className="text-[13px] font-semibold">不同细节（{details.length}）</h4>
          <ul className="space-y-1 text-[12px] text-label-2">
            {details.map((d) => (
              <li key={d.detail} className="break-words whitespace-pre-wrap">
                {d.detail}
                {d.count > 1 && <span className="text-label-3"> ×{d.count}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
