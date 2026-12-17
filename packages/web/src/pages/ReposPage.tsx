import type { RepoProfileSummary, RepoProfileView } from '@agentcowork/shared';
import { Plus } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { Markdown } from '../components/Markdown';
import { Button } from '../components/ui/button';
import { fieldClass } from '../components/ui/field';
import { Badge, Card, Note, SectionTitle } from '../components/ui/misc';
import { PageShell } from '../components/ui/page-shell';
import { ApiError, type Api } from '../lib/api';
import { relativeTime } from '../lib/format';

const NAME_KEY = 'agentcowork.human-name';

function loadName(): string {
  try {
    return localStorage.getItem(NAME_KEY) ?? '';
  } catch {
    return '';
  }
}

/** Cross-room repository profiles: view and edit (design 8.9). */
export function ReposPage({ api }: { api: Api }) {
  const [repos, setRepos] = useState<RepoProfileSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');

  const reload = useCallback(
    () =>
      api.repos().then(
        (r) => {
          setRepos(r.repos);
          // Open the most recently updated profile instead of an empty pane.
          setSelected((cur) => cur ?? r.repos[0]?.repo ?? null);
        },
        (e: Error) => {
          // A hub from before repository profiles has no such route: show the empty list.
          if (e instanceof ApiError && e.status === 404) setRepos([]);
          else setError(`加载失败：${e.message}`);
        },
      ),
    [api],
  );
  useEffect(() => {
    void reload();
  }, [reload]);

  const startCreate = () => {
    const name = newName.trim();
    if (!name) return;
    setSelected(name);
    setCreating(false);
    setNewName('');
  };

  return (
    <PageShell
      current="repos"
      title="仓库档案"
      subtitle="每个仓库一份跨房间的档案：负责什么、对外接口、关键约束。成员离开房间时更新，新房间加入时自动带上；也可以在这里手工编辑。"
      actions={
        <Button variant="primary" onClick={() => setCreating(!creating)}>
          <Plus className="size-4" strokeWidth={2} />
          新建档案
        </Button>
      }
    >
      {creating && (
        <Card className="mb-4 p-4">
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              startCreate();
            }}
          >
            <input
              className={`${fieldClass} block h-8 min-w-0 flex-1 font-mono`}
              placeholder="仓库名，与 agent 加入房间时上报的 repo.name 一致"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              maxLength={200}
              aria-label="仓库名"
              autoFocus
            />
            <Button type="submit" variant="primary" disabled={!newName.trim()}>
              开始编辑
            </Button>
          </form>
        </Card>
      )}
      {error && <p className="mb-3 text-sm text-red">{error}</p>}
      {repos === null && !error && <p className="text-sm text-label-2">加载中…</p>}
      <div className="grid gap-4 md:grid-cols-[17rem_1fr]">
        <div className="min-w-0">
          <SectionTitle>仓库</SectionTitle>
          {repos !== null && repos.length === 0 && !selected && (
            <Card className="p-6 text-center text-sm text-label-2">
              暂无仓库档案。成员离开房间时会自动写入，也可以点“新建档案”手工添加。
            </Card>
          )}
          {repos !== null && repos.length > 0 && (
            <Card className="overflow-hidden">
              <ul className="divide-y divide-separator">
                {repos.map((r) => (
                  <li key={r.repo}>
                    <button
                      type="button"
                      onClick={() => setSelected(r.repo)}
                      aria-current={r.repo === selected ? 'true' : undefined}
                      className={`block w-full px-4 py-2.5 text-left transition-colors hover:bg-fill ${
                        r.repo === selected ? 'bg-fill' : ''
                      }`}
                    >
                      <div className="truncate font-mono text-sm font-medium">{r.repo}</div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-label-3">
                        <Badge>v{r.version}</Badge>
                        <span className="min-w-0 truncate">{r.updated_by}</span>
                        <span>{relativeTime(r.updated_at)}</span>
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </div>
        <div className="min-w-0">
          {selected ? (
            <ProfilePane key={selected} api={api} repo={selected} onSaved={() => void reload()} />
          ) : (
            repos !== null &&
            repos.length > 0 && (
              <Card className="p-8 text-center text-sm text-label-2">选择一个仓库查看档案。</Card>
            )
          )}
        </div>
      </div>
    </PageShell>
  );
}

function ProfilePane({ api, repo, onSaved }: { api: Api; repo: string; onSaved: () => void }) {
  // null: not loaded yet; a profile with version 0 and empty content: none exists yet.
  const [profile, setProfile] = useState<RepoProfileView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [name, setName] = useState(loadName);
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);

  const load = useCallback(async () => {
    try {
      setProfile(await api.repo(repo));
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setProfile({ repo, content: '', version: 0, updated_by: '', updated_at: '' });
        setEditing(true);
      } else {
        setError(`加载失败：${err instanceof Error ? err.message : '未知错误'}`);
      }
    }
  }, [api, repo]);
  useEffect(() => {
    void load();
  }, [load]);

  const save = async () => {
    if (!profile) return;
    setBusy(true);
    setError(null);
    setConflict(false);
    try {
      try {
        localStorage.setItem(NAME_KEY, name.trim());
      } catch {
        // Private mode: the name is just not remembered.
      }
      const saved = await api.saveRepo(repo, {
        ...(name.trim() ? { name: name.trim() } : {}),
        content: draft,
        base_version: profile.version,
      });
      setProfile(saved);
      setEditing(false);
      onSaved();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'VERSION_CONFLICT') {
        // Someone else saved first: show the newest text, keep the draft so nothing is lost.
        setConflict(true);
        const current = err.data.current as RepoProfileView | null | undefined;
        if (current) setProfile(current);
        else await load();
      } else {
        setError(
          err instanceof ApiError && err.status === 404
            ? '保存失败：这个 Hub 版本还不支持仓库档案，升级后再试。'
            : `保存失败：${err instanceof Error ? err.message : '未知错误'}`,
        );
      }
    } finally {
      setBusy(false);
    }
  };

  if (!profile)
    return error ? (
      <p className="text-sm text-red">{error}</p>
    ) : (
      <p className="text-sm text-label-2">加载中…</p>
    );
  const isNew = profile.version === 0;

  return (
    <div>
      <SectionTitle
        action={
          !editing && (
            <Button
              size="sm"
              variant="tinted"
              onClick={() => {
                setDraft(profile.content);
                setConflict(false);
                setEditing(true);
              }}
            >
              编辑
            </Button>
          )
        }
      >
        <span className="font-mono">{repo}</span>
        {!isNew && ` · v${profile.version}`}
      </SectionTitle>
      <Card className="p-4">
        {conflict && (
          <div className="mb-3">
            <Note tone="orange">
              保存失败：档案刚刚被别人更新到 v{profile.version}
              。下面是最新内容，你的草稿还在输入框里，合并后再保存。
            </Note>
          </div>
        )}
        {editing ? (
          <div className="space-y-3">
            <textarea
              className={`${fieldClass} min-h-72 font-mono`}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              maxLength={6000}
              aria-label="档案内容"
              placeholder="这个仓库负责什么、对外提供哪些接口、关键约束和约定。不写具体需求。"
            />
            {conflict && (
              <details className="text-[13px]">
                <summary className="cursor-pointer text-label-2">
                  查看最新内容 v{profile.version}
                </summary>
                <div className="mt-2">
                  <Markdown text={profile.content} />
                </div>
              </details>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <input
                className={`${fieldClass} block h-8 w-40`}
                placeholder="你的名字"
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={64}
                aria-label="你的名字"
              />
              <Button
                variant="primary"
                disabled={busy || !draft.trim()}
                onClick={() => void save()}
              >
                保存
              </Button>
              {!isNew && (
                <Button
                  disabled={busy}
                  onClick={() => {
                    setEditing(false);
                    setConflict(false);
                  }}
                >
                  取消
                </Button>
              )}
              <span className="ml-auto text-[12px] text-label-3 tabular-nums">
                {draft.length} / 6000
              </span>
            </div>
            {error && <Note tone="red">{error}</Note>}
          </div>
        ) : (
          <>
            <Markdown text={profile.content} />
            <p className="mt-4 flex flex-wrap items-center gap-x-2 text-[12px] text-label-3">
              <span>{profile.updated_by}</span>
              <span>{relativeTime(profile.updated_at)}</span>
              {profile.room && (
                <a
                  href={`#/rooms/${encodeURIComponent(profile.room)}`}
                  className="font-mono text-accent hover:underline"
                >
                  {profile.room}
                </a>
              )}
            </p>
          </>
        )}
      </Card>
    </div>
  );
}
