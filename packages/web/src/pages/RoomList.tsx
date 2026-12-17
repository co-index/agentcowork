import type { RoomSummaryView, SearchHit } from '@agentcowork/shared';
import { ChevronRight, Plus, Search } from 'lucide-react';
import { useEffect, useState } from 'react';
import { SearchResults } from '../components/SearchResults';
import { Button } from '../components/ui/button';
import { fieldClass } from '../components/ui/field';
import { Badge, Card, Dot, Note, type DotState } from '../components/ui/misc';
import { PageShell } from '../components/ui/page-shell';
import { Segmented } from '../components/ui/segmented';
import { Select } from '../components/ui/select';
import { ApiError, type Api } from '../lib/api';
import { relativeTime, ROOM_TYPE_LABELS, STAGE_LABELS } from '../lib/format';

const STATUS_DOT: Record<string, DotState> = { open: 'live', paused: 'working', closed: 'off' };
const STATUS_COLOR: Record<string, string> = {
  open: 'text-green',
  paused: 'text-orange',
  closed: 'text-label-3',
};
const STATUS_TEXT: Record<string, string> = { open: '进行中', paused: '已暂停', closed: '已关闭' };

export function RoomList({ api }: { api: Api }) {
  const [rooms, setRooms] = useState<RoomSummaryView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<'active' | 'all'>('active');
  const [showCreate, setShowCreate] = useState(false);
  const [text, setText] = useState('');
  const [search, setSearch] = useState<{ query: string; hits: SearchHit[] } | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    const load = () =>
      api
        .rooms()
        .then((r) => setRooms(r.rooms))
        .catch((e: Error) => setError(e.message));
    void load();
    const timer = setInterval(load, 10_000);
    return () => clearInterval(timer);
  }, [api]);

  const runSearch = async () => {
    const query = text.trim();
    if (query.length < 2) return;
    setSearching(true);
    setSearchError(null);
    try {
      setSearch({ query, hits: (await api.search(query)).hits });
    } catch (err) {
      setSearchError(
        err instanceof ApiError && err.status === 404
          ? '这个 Hub 版本还不支持搜索，升级后再试。'
          : `搜索失败：${err instanceof Error ? err.message : '未知错误'}`,
      );
    } finally {
      setSearching(false);
    }
  };
  const onTextChange = (value: string) => {
    setText(value);
    if (!value.trim()) {
      setSearch(null);
      setSearchError(null);
    }
  };

  const shown = (rooms ?? []).filter((r) => filter === 'all' || r.status !== 'closed');

  return (
    <PageShell
      current="rooms"
      title="房间"
      subtitle={
        <>
          房间由 agent 通过 <code className="font-mono text-[13px]">room_create</code>{' '}
          创建；在这里旁观讨论、插话。第一次用？看{' '}
          <a href="#/guide" className="text-accent">
            使用说明
          </a>
          。
        </>
      }
      actions={
        <>
          <Segmented
            aria-label="房间筛选"
            value={filter}
            onChange={setFilter}
            items={[
              { value: 'active', label: '进行中' },
              { value: 'all', label: '全部' },
            ]}
          />
          <Button variant="primary" onClick={() => setShowCreate(!showCreate)}>
            <Plus className="size-4" strokeWidth={2} />
            新建房间
          </Button>
        </>
      }
    >
      <form
        role="search"
        className="mb-4 flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void runSearch();
        }}
      >
        <div className="relative min-w-0 flex-1">
          <Search
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-label-3"
            strokeWidth={2}
          />
          <input
            type="search"
            className={`${fieldClass} block h-9 pl-9`}
            placeholder="搜索所有房间的结论板和发言（回车，至少 2 个字）"
            value={text}
            onChange={(e) => onTextChange(e.target.value)}
            aria-label="搜索房间内容"
          />
        </div>
        <Button type="submit" variant="secondary" disabled={searching || text.trim().length < 2}>
          搜索
        </Button>
      </form>
      {searchError && <p className="mb-3 text-sm text-red">{searchError}</p>}
      {search && <SearchResults hits={search.hits} query={search.query} />}
      {showCreate && <CreateRoom api={api} onCreated={() => setShowCreate(false)} />}
      {!search && error && <p className="mb-3 text-sm text-red">{error}</p>}
      {!search && rooms === null && !error && <p className="text-sm text-label-2">加载中…</p>}
      {!search && rooms !== null && shown.length === 0 && (
        <Card className="p-8 text-center text-sm text-label-2">
          还没有房间。打开“接入 Agent”配置好你的 agent，然后对它说：“开一个房间讨论
          &lt;需求&gt;，我是产品角色”。
        </Card>
      )}
      {!search && shown.length > 0 && (
        <Card className="overflow-hidden">
          <ul className="divide-y divide-separator">
            {shown.map((r) => (
              <li key={r.id}>
                <a
                  href={`#/rooms/${encodeURIComponent(r.slug)}`}
                  className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-fill"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium">{r.title}</div>
                    {r.summary && (
                      <div className="mt-0.5 truncate text-[13px] text-label-2" title={r.summary}>
                        {r.summary}
                      </div>
                    )}
                    <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[12px]">
                      <span className="font-mono text-label-3">{r.slug}</span>
                      <Badge
                        tone={r.type === 'bug' ? 'red' : r.type === 'discussion' ? 'teal' : 'blue'}
                      >
                        {ROOM_TYPE_LABELS[r.type]?.short ?? r.type}
                      </Badge>
                      <Badge>{STAGE_LABELS[r.stage] ?? r.stage}</Badge>
                      <span
                        className={`inline-flex items-center gap-1.5 ${STATUS_COLOR[r.status] ?? 'text-label-3'}`}
                      >
                        <Dot state={STATUS_DOT[r.status] ?? 'off'} />
                        {STATUS_TEXT[r.status] ?? r.status}
                      </span>
                      <span className="text-label-3 tabular-nums">{r.member_count} 人</span>
                    </div>
                  </div>
                  <span className="shrink-0 text-[12px] text-label-3">
                    {relativeTime(r.last_message_at)}
                  </span>
                  <ChevronRight className="size-4 shrink-0 text-label-4" strokeWidth={2} />
                </a>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </PageShell>
  );
}

function CreateRoom({ api, onCreated }: { api: Api; onCreated: () => void }) {
  const [title, setTitle] = useState('');
  const [requirement, setRequirement] = useState('');
  const [type, setType] = useState<'feature' | 'bug' | 'discussion'>('feature');
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const create = async () => {
    if (!title.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      const result = await api.createRoom({
        title: title.trim(),
        requirement: requirement.trim() || undefined,
        type,
        role: 'product',
      });
      window.location.hash = `#/rooms/${encodeURIComponent(result.room.slug)}`;
      onCreated();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '创建失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="mb-4 p-4">
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
          <label className="block space-y-1.5">
            <span className="block text-[13px] font-semibold">房间标题</span>
            <input
              className={`${fieldClass} block h-8`}
              placeholder="房间标题"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              maxLength={200}
              aria-label="房间标题"
              autoFocus
            />
          </label>
          <div className="space-y-1.5">
            <span className="block text-[13px] font-semibold">类型</span>
            <Select
              aria-label="房间类型"
              className="w-full sm:w-44"
              value={type}
              onChange={(v) => setType(v as 'feature' | 'bug' | 'discussion')}
              options={[
                { value: 'feature', label: '需求（完整流程）' },
                { value: 'bug', label: 'Bug 排查' },
                { value: 'discussion', label: '问题讨论（只讨论）' },
              ]}
            />
          </div>
        </div>
        <label className="block space-y-1.5">
          <span className="block text-[13px] font-semibold">描述</span>
          <textarea
            className={`${fieldClass} min-h-20`}
            placeholder={
              type === 'discussion'
                ? '要讨论的问题（可选）'
                : type === 'bug'
                  ? 'Bug 描述（可选）'
                  : '需求描述（可选）'
            }
            value={requirement}
            onChange={(e) => setRequirement(e.target.value)}
            maxLength={50000}
            aria-label="描述"
          />
        </label>
        <div className="flex items-center gap-3">
          <Button type="submit" variant="primary" disabled={busy || !title.trim()}>
            创建并进入
          </Button>
          {notice && <Note tone="red">{notice}</Note>}
        </div>
      </form>
    </Card>
  );
}
