import type {
  FeedbackCategory,
  FeedbackSource,
  FeedbackStatus,
  FeedbackView,
} from '@agentcowork/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { FeedbackForm } from '../components/FeedbackForm';
import {
  FeedbackEvents,
  FeedbackStats,
  matchesSource,
  SOURCE_FILTERS,
  SOURCE_LABELS,
  SourceBadges,
} from '../components/FeedbackParts';
import { Markdown } from '../components/Markdown';
import { Button } from '../components/ui/button';
import { fieldClass } from '../components/ui/field';
import { Badge, Card, Note, type Tone } from '../components/ui/misc';
import { PageShell } from '../components/ui/page-shell';
import { Segmented } from '../components/ui/segmented';
import { Select } from '../components/ui/select';
import { fetchHubVersion, type Api } from '../lib/api';
import {
  clientLabel,
  FEEDBACK_CATEGORY_LABELS,
  FEEDBACK_STATUS_LABELS,
  relativeTime,
} from '../lib/format';

type StatusTab = FeedbackStatus | 'all';
const TABS: StatusTab[] = ['open', 'fixed', 'resolved', 'wontfix', 'all'];
const EMPTY_TEXT: Record<StatusTab, string> = {
  open: '没有待处理的反馈',
  fixed: '没有待验证的已修复反馈',
  resolved: '没有已解决的反馈',
  wontfix: '没有标记为不处理的反馈',
  all: '还没有任何反馈',
};
const STATUS_TONE: Record<FeedbackStatus, Tone> = {
  open: 'orange',
  fixed: 'blue',
  resolved: 'green',
  wontfix: 'gray',
};

export function FeedbackPage({ api }: { api: Api }) {
  const [tab, setTab] = useState<StatusTab>('open');
  const [category, setCategory] = useState<FeedbackCategory | ''>('');
  const [source, setSource] = useState<FeedbackSource | ''>('');
  const [items, setItems] = useState<FeedbackView[] | null>(null);
  const [openCount, setOpenCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [composing, setComposing] = useState(false);
  const [thanks, setThanks] = useState(false);

  const seq = useRef(0);
  const load = useCallback(async () => {
    // Only the latest request may write state, so switching filters never shows stale data.
    const mine = ++seq.current;
    try {
      const r = await api.feedback({
        status: tab,
        ...(category ? { category } : {}),
        ...(source ? { source } : {}),
      });
      if (mine !== seq.current) return;
      setItems(r.feedback.filter((f) => matchesSource(f, source)));
      setOpenCount(r.open_count);
      setError(null);
    } catch (e) {
      if (mine !== seq.current) return;
      setError(e instanceof Error ? e.message : '加载失败');
    }
  }, [api, tab, category, source]);

  useEffect(() => {
    setItems(null);
    void load();
  }, [load]);

  return (
    <PageShell
      current="feedback"
      title="使用反馈"
      subtitle="按来源查看 Hub 检测线索、Agent 反馈和人工建议。自动检测不是故障结论；展开可复制诊断编号。"
      actions={
        !composing && (
          <Button
            variant="primary"
            onClick={() => {
              setComposing(true);
              setThanks(false);
            }}
          >
            提交反馈
          </Button>
        )
      }
    >
      {composing && (
        <FeedbackForm
          api={api}
          onCancel={() => setComposing(false)}
          onSubmitted={() => {
            setComposing(false);
            setThanks(true);
            setTab('open');
            void load();
          }}
        />
      )}
      {thanks && (
        <Card className="mb-4 p-4 text-sm text-label-2">
          已提交，谢谢！处理后会在这条反馈上写处理说明。
        </Card>
      )}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="max-w-full overflow-x-auto">
          <Segmented
            aria-label="状态"
            value={tab}
            onChange={setTab}
            items={TABS.map((t) => ({
              value: t,
              label: `${FEEDBACK_STATUS_LABELS[t]}${t === 'open' && openCount > 0 ? ` (${openCount})` : ''}`,
            }))}
          />
        </div>
        <div className="flex items-center gap-2">
          <Select
            aria-label="来源"
            className="w-36"
            value={source}
            onChange={(v) => setSource(v as FeedbackSource | '')}
            options={[
              { value: '', label: '全部来源' },
              ...SOURCE_FILTERS.map((value) => ({ value, label: SOURCE_LABELS[value] })),
            ]}
          />
          <Select
            aria-label="分类"
            className="w-32"
            value={category}
            onChange={(v) => setCategory(v as FeedbackCategory | '')}
            options={[
              { value: '', label: '全部' },
              ...Object.entries(FEEDBACK_CATEGORY_LABELS).map(([value, label]) => ({
                value,
                label,
              })),
            ]}
          />
        </div>
      </div>

      <div className="space-y-3">
        {error && <p className="text-sm text-red">{error}</p>}
        {items === null && !error && <p className="text-sm text-label-2">加载中…</p>}
        {items?.length === 0 && (
          <Card className="p-8 text-center text-sm text-label-2">{EMPTY_TEXT[tab]}</Card>
        )}
        {items?.map((f) => (
          <FeedbackCard key={f.id} api={api} item={f} onChanged={load} />
        ))}
      </div>
    </PageShell>
  );
}

function FeedbackCard({
  api,
  item,
  onChanged,
}: {
  api: Api;
  item: FeedbackView;
  onChanged: () => Promise<void>;
}) {
  const [expanded, setExpanded] = useState(false);
  const [note, setNote] = useState(item.note ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const client = clientLabel(item.client);

  const [pickingFixed, setPickingFixed] = useState(false);
  const [fixedIn, setFixedIn] = useState(item.fixed_in ?? '');

  useEffect(() => {
    // Default to the running hub's version, the likeliest release for a fix just made.
    if (!pickingFixed || fixedIn) return;
    void fetchHubVersion().then((v) => v && setFixedIn((cur) => cur || v.version));
  }, [pickingFixed, fixedIn]);

  const update = async (status: FeedbackStatus, version?: string) => {
    setBusy(true);
    setError(null);
    try {
      await api.updateFeedback(item.id, {
        status,
        note: note.trim(),
        ...(status === 'fixed' && version ? { fixed_in: version } : {}),
      });
      setPickingFixed(false);
      await onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : '更新失败');
    } finally {
      setBusy(false);
    }
  };

  const statusOptions: { value: FeedbackStatus; label: string }[] = [
    { value: 'open', label: '待处理' },
    { value: 'fixed', label: '已修复待验证' },
    { value: 'resolved', label: '已解决' },
    { value: 'wontfix', label: '不处理' },
  ];

  return (
    <Card>
      <article>
        <button
          onClick={() => setExpanded(!expanded)}
          aria-expanded={expanded}
          className="block w-full space-y-1.5 rounded-card px-4 py-3 text-left transition-colors hover:bg-fill"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 text-sm font-semibold break-words">{item.title}</span>
            <Badge tone="blue">{FEEDBACK_CATEGORY_LABELS[item.category] ?? item.category}</Badge>
            <SourceBadges item={item} />
            {item.status !== 'open' && (
              <Badge tone={STATUS_TONE[item.status]}>{FEEDBACK_STATUS_LABELS[item.status]}</Badge>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-label-3">
            <span>{item.reporter}</span>
            {client && <span>{client}</span>}
            {item.tool && <span className="font-mono">{item.tool}</span>}
            {item.error_code && <span className="font-mono">{item.error_code}</span>}
            {item.occurrences === undefined && <span>{relativeTime(item.created_at)}</span>}
          </div>
          <FeedbackStats item={item} />
        </button>
        {item.room && (
          <div className="px-4 pb-3 text-[12px]">
            <a
              href={`#/rooms/${encodeURIComponent(item.room.slug)}`}
              className="font-mono text-accent hover:underline"
            >
              {item.room.slug}
            </a>
          </div>
        )}
        {expanded && (
          <div className="space-y-3 border-t border-separator px-4 py-3 text-sm">
            <div className="text-xs text-label-3">
              反馈编号 <code className="select-all">{item.id}</code>
            </div>
            <Markdown text={item.detail} />
            <FeedbackEvents item={item} />
            <textarea
              className={`${fieldClass} min-h-16`}
              placeholder="处理说明（可选）"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={2000}
              aria-label="处理说明"
            />
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[13px] text-label-2">状态</span>
              <Select
                aria-label="更改状态"
                size="sm"
                className="w-36"
                disabled={busy}
                value={pickingFixed ? 'fixed' : item.status}
                onChange={(v) => {
                  if (v === 'fixed') setPickingFixed(true);
                  else if (v !== item.status) void update(v as FeedbackStatus);
                }}
                options={statusOptions}
              />
              {pickingFixed && (
                <>
                  <input
                    className={`${fieldClass} w-28`}
                    aria-label="修复版本"
                    placeholder="修复版本，如 0.15.0"
                    value={fixedIn}
                    onChange={(e) => setFixedIn(e.target.value.trim())}
                    maxLength={20}
                  />
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busy || (fixedIn !== '' && !/^\d+\.\d+\.\d+$/.test(fixedIn))}
                    onClick={() => void update('fixed', fixedIn)}
                  >
                    标记已修复
                  </Button>
                  <Button size="sm" variant="plain" onClick={() => setPickingFixed(false)}>
                    取消
                  </Button>
                </>
              )}
              {error && <Note tone="red">{error}</Note>}
            </div>
          </div>
        )}
      </article>
    </Card>
  );
}
