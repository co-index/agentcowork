import type {
  BasedOn,
  BoardSectionView,
  DeliveryView,
  PendingQuestionView,
} from '@agentcowork/shared';
import { useState } from 'react';
import { ApiError, type Api, type RoomDetail } from '../lib/api';
import { taskAvailability } from '../lib/development';
import { boardLabel, relativeTime } from '../lib/format';
import {
  boardDocument,
  boardSides,
  documentFileName,
  downloadText,
  keysForSide,
  TEST_VIEW,
  TEST_VIEW_LABEL,
} from '../lib/side-doc';
import { ChevronDown, ChevronRight, ChevronsRight, Download } from 'lucide-react';
import { DevTaskControl, DevTaskPanel, useDevTask } from './DevTask';
import { Markdown } from './Markdown';
import { Button, IconButton } from './ui/button';
import { fieldClass } from './ui/field';
import { Badge, Card } from './ui/misc';
import { Select } from './ui/select';

const ALL = '';

/** Markers the hub writes where it masked something it took for a secret (design 10.1). */
export function redactionCount(content: string): number {
  return content.match(/\[REDACTED:[a-z_]+\]/g)?.length ?? 0;
}

export const REDACTION_TIP =
  '这段内容写入时被自动脱敏，原文没有保存。若被替换的不是密钥（例如测试步骤、文件路径），请原作者核对并补回；不要把真实密钥贴回来。';

function storedSide(slug: string): string {
  try {
    return localStorage.getItem(`agentcowork.boardSide.${slug}`) ?? ALL;
  } catch {
    return ALL;
  }
}

export function Board({
  api,
  slug,
  room,
  sections,
  members,
  pending,
  deliveries,
  onChanged,
  onCollapse,
}: {
  api: Api;
  slug: string;
  room: RoomDetail['room'];
  sections: Record<string, BoardSectionView>;
  members: RoomDetail['members'];
  pending: PendingQuestionView[];
  /** Delivery records, added to the downloaded document. */
  deliveries?: DeliveryView[];
  onChanged: () => void;
  /** Folds the board column away (the room page then shows a rail to unfold it). */
  onCollapse?: () => void;
}) {
  const allKeys = Object.keys(sections);
  const sides = boardSides(allKeys, members);
  // Which side the reader looks at: shared sections plus that side's own context and plan.
  const [side, setSideState] = useState(() => storedSide(slug));
  const current =
    (side === TEST_VIEW && room.type !== 'discussion') || sides.some((s) => s.handle === side)
      ? side
      : ALL;
  const devTask = useDevTask(slug, room, sections);
  const setSide = (value: string) => {
    devTask.close();
    setSideState(value);
    try {
      localStorage.setItem(`agentcowork.boardSide.${slug}`, value);
    } catch {
      // ignore
    }
  };
  const keys = keysForSide(allKeys, current || null);
  // Remounts the jump menu after each jump, so it shows "跳到…" again and the same entry works twice.
  const [jumps, setJumps] = useState(0);
  const download = () =>
    downloadText(
      documentFileName(slug, current || null),
      boardDocument({
        room,
        board: sections,
        members,
        pending,
        deliveries,
        handle: current || null,
      }),
    );

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-canvas">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-separator px-4 py-2">
        {onCollapse && (
          <IconButton label="收起结论板" size="sm" className="-ml-1.5" onClick={onCollapse}>
            <ChevronsRight className="size-3.5" strokeWidth={2.2} />
          </IconButton>
        )}
        <h2 className="mr-1 shrink-0 text-[13px] font-semibold">结论板</h2>
        {allKeys.length > 0 && (
          <Select
            aria-label="查看哪一端"
            size="sm"
            value={current}
            onChange={setSide}
            options={[
              { value: ALL, label: '全部', hint: `${allKeys.length} 项` },
              // Discussion rooms build nothing and have no test document.
              ...(room.type === 'discussion' ? [] : [{ value: TEST_VIEW, label: TEST_VIEW_LABEL }]),
              ...sides.map((s) => ({
                value: s.handle,
                label: s.label,
                hint: s.gone ? '已离开' : undefined,
              })),
            ]}
            className="max-w-[11rem]"
          />
        )}
        {keys.length > 1 && (
          <Select
            key={jumps}
            aria-label="跳到"
            size="sm"
            value=""
            placeholder="跳到…"
            onChange={(key) => {
              document
                .getElementById(`board-${key}`)
                ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
              setJumps((n) => n + 1);
            }}
            options={keys.map((key) => ({ value: key, label: boardLabel(key) }))}
            className="max-w-[10rem]"
          />
        )}
        <div className="ml-auto flex min-w-0 flex-wrap items-center gap-2">
          <DevTaskControl
            availability={taskAvailability(room, members)}
            side={current}
            onCopy={(m) => void devTask.copy(m)}
          />
          <Button
            variant="tinted"
            size="sm"
            disabled={allKeys.length === 0}
            onClick={download}
            title={
              current === TEST_VIEW
                ? '下载测试文档（Markdown）：需求、测试用例与结果、接口契约、决定、待确认问题，附各端方案'
                : current
                  ? '下载这一端的文档（Markdown）：需求、本端现状与方案、接口契约、决定、待办、测试文档、待确认问题，附其他端方案'
                  : '下载完整结论板（Markdown）'
            }
          >
            <Download className="size-3.5" strokeWidth={2.2} />
            下载
          </Button>
        </div>
      </div>
      {devTask.task && <DevTaskPanel task={devTask.task} onClose={devTask.close} />}
      <div className="relative min-h-0 flex-1 space-y-2.5 overflow-y-auto px-4 py-3">
        {keys.length === 0 && (
          <p className="text-center text-sm text-label-3">还没有内容。可以新建一个结论板条目。</p>
        )}
        {keys.map((key) => (
          <Section key={key} api={api} slug={slug} section={sections[key]!} onChanged={onChanged} />
        ))}
        <NewSection api={api} slug={slug} onChanged={onChanged} />
      </div>
    </section>
  );
}

function Section({
  api,
  slug,
  section,
  onChanged,
}: {
  api: Api;
  slug: string;
  section: BoardSectionView;
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(true);
  /** Edit draft: copied from the section when editing starts, with the version it is based on. */
  const [draft, setDraft] = useState<{ content: string; baseVersion: number } | null>(null);
  /** Newer content written by someone else while editing (VERSION_CONFLICT). */
  const [conflict, setConflict] = useState<BoardSectionView | null>(null);
  const editing = draft !== null;
  const [history, setHistory] = useState<BoardSectionView[] | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const startEdit = () => {
    setDraft({ content: section.content, baseVersion: section.version });
    setConflict(null);
    setNotice(null);
  };
  const cancelEdit = () => {
    setDraft(null);
    setConflict(null);
    setNotice(null);
  };

  const save = async () => {
    if (!draft) return;
    try {
      // Based on the version the draft was copied from, so newer edits are never overwritten.
      await api.updateBoard(slug, section.key, {
        content: draft.content,
        base_version: draft.baseVersion,
      });
      cancelEdit();
      onChanged();
    } catch (err) {
      const current = err instanceof ApiError ? (err.data.current as BoardSectionView) : undefined;
      if (err instanceof ApiError && err.code === 'VERSION_CONFLICT' && current) {
        setConflict(current);
        setDraft({ content: draft.content, baseVersion: current.version });
        setNotice(
          `编辑期间 ${current.updated_by} 已改到 v${current.version}。请对照下方最新内容合并后再保存`,
        );
        onChanged();
      } else {
        setNotice(err instanceof ApiError ? err.message : '保存失败');
      }
    }
  };

  const toggleHistory = async () => {
    if (history) return setHistory(null);
    const res = await api.boardHistory(slug, section.key);
    setHistory(res.versions);
  };

  return (
    <Card id={`board-${section.key}`} className="scroll-mt-3 overflow-hidden">
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1 px-4 py-2.5 text-[12px]">
        <button
          onClick={() => setOpen(!open)}
          className="inline-flex items-center gap-1 text-[13px] font-semibold text-label"
          aria-expanded={open}
          title={section.key}
        >
          {open ? (
            <ChevronDown className="size-3.5 text-label-3" strokeWidth={2.4} aria-hidden />
          ) : (
            <ChevronRight className="size-3.5 text-label-3" strokeWidth={2.4} aria-hidden />
          )}
          {boardLabel(section.key)}
        </button>
        <span className="tabular-nums text-label-3">v{section.version}</span>
        <BasedOnLabel basedOn={section.based_on} />
        {redactionCount(section.content) > 0 && (
          <Badge tone="orange" title={REDACTION_TIP}>
            含 {redactionCount(section.content)} 处脱敏
          </Badge>
        )}
        <span className="ml-auto text-label-3">
          {section.updated_by} · {relativeTime(section.updated_at)}
        </span>
        <Button
          variant="plain"
          size="sm"
          onClick={() => (editing ? cancelEdit() : startEdit())}
          className="h-6 px-2 text-[12px]"
        >
          {editing ? '取消' : '编辑'}
        </Button>
        {section.version > 1 && (
          <Button
            variant="plain"
            size="sm"
            onClick={() => void toggleHistory()}
            className="h-6 px-2 text-[12px]"
          >
            {history ? '收起历史' : '历史'}
          </Button>
        )}
      </header>
      {open && (
        <div className="border-t border-separator px-4 py-3">
          {editing ? (
            <>
              <textarea
                className={`${fieldClass} min-h-48 font-mono text-[13px]`}
                value={draft.content}
                onChange={(e) => setDraft({ ...draft, content: e.target.value })}
                maxLength={50000}
                aria-label={`${section.key} 内容`}
              />
              {conflict && (
                <details open className="mt-2 rounded-[8px] bg-orange/10 p-3 text-sm">
                  <summary className="cursor-pointer text-[12px] font-medium text-orange">
                    最新内容 v{conflict.version}（{conflict.updated_by}）
                  </summary>
                  <pre className="relative mt-1 max-h-64 overflow-auto text-[12px] whitespace-pre-wrap">
                    {conflict.content}
                  </pre>
                </details>
              )}
              <div className="mt-3 flex items-center gap-2">
                <Button variant="primary" onClick={() => void save()}>
                  保存
                </Button>
                <Button variant="secondary" onClick={cancelEdit}>
                  取消
                </Button>
                {notice && <span className="text-[12px] text-red">{notice}</span>}
              </div>
            </>
          ) : (
            <Markdown text={section.content} />
          )}
        </div>
      )}
      {history && (
        <ol className="divide-y divide-separator border-t border-separator bg-fill/50">
          {history.slice(1).map((v) => (
            <li key={v.version} className="px-4 py-3">
              <p className="mb-1 text-[12px] text-label-3">
                <span className="tabular-nums">v{v.version}</span> · {v.updated_by} ·{' '}
                {relativeTime(v.updated_at)}
                {v.based_on && ' · '}
                <BasedOnLabel basedOn={v.based_on} />
              </p>
              <Markdown text={v.content} />
            </li>
          ))}
        </ol>
      )}
    </Card>
  );
}

function BasedOnLabel({ basedOn }: { basedOn?: BasedOn }) {
  if (!basedOn || (!basedOn.branch && !basedOn.commit)) return null;
  const commit = basedOn.commit?.slice(0, 7);
  return (
    <span className="text-label-3" title="这一版结论所基于的代码分支 / commit">
      基于{' '}
      {[basedOn.branch, commit && (basedOn.branch ? `@ ${commit}` : commit)]
        .filter(Boolean)
        .join(' ')}
    </span>
  );
}

function NewSection({ api, slug, onChanged }: { api: Api; slug: string; onChanged: () => void }) {
  const [key, setKey] = useState('');
  const [content, setContent] = useState('');
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const save = async () => {
    try {
      await api.updateBoard(slug, key.trim(), { content, base_version: 0 });
      setKey('');
      setContent('');
      setOpen(false);
      setNotice(null);
      onChanged();
    } catch (err) {
      setNotice(err instanceof ApiError ? err.message : '保存失败');
    }
  };

  if (!open) {
    return (
      <Button variant="plain" onClick={() => setOpen(true)} className="self-start">
        + 新建结论板条目
      </Button>
    );
  }
  return (
    <Card className="space-y-2 p-4">
      <input
        className={`${fieldClass} font-mono`}
        placeholder="key，例如 contract（接口契约）或 plan.frontend（前端方案）"
        value={key}
        onChange={(e) => setKey(e.target.value)}
        aria-label="条目 key"
      />
      <textarea
        className={`${fieldClass} min-h-24`}
        placeholder="Markdown 内容"
        value={content}
        onChange={(e) => setContent(e.target.value)}
        maxLength={50000}
        aria-label="新条目内容"
      />
      <div className="flex items-center gap-2">
        <Button variant="primary" onClick={() => void save()} disabled={!key.trim()}>
          创建
        </Button>
        <Button variant="secondary" onClick={() => setOpen(false)}>
          取消
        </Button>
        {notice && <span className="text-[12px] text-red">{notice}</span>}
      </div>
    </Card>
  );
}
