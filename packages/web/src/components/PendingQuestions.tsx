import { useState } from 'react';
import type { RoomDetail } from '../lib/api';
import { targetLabel } from '../lib/format';
import { ChevronRight, LoaderCircle, MessageSquareText, Reply } from 'lucide-react';
import { Markdown } from './Markdown';
import { Button, IconButton } from './ui/button';
import { cx } from './ui/cx';
import { Badge } from './ui/misc';

const EXCERPT = 80;

type Question = RoomDetail['pending_questions'][number];

/**
 * Unanswered questions and who still owes a reply. Collapsed to one line by default so it never
 * covers the thread; questions only a human can answer (no agent has the role, design 9.2) are
 * flagged in orange on that line. A click on a question shows its full text with "reply" and
 * "show in thread" buttons.
 */
export function PendingQuestions({
  questions,
  members,
  onReply,
  onShowInThread,
}: {
  questions: RoomDetail['pending_questions'];
  members: RoomDetail['members'];
  /** Starts a human reply to the question (carries reply_to_seq). */
  onReply?: (q: Question) => void;
  /** Scrolls the thread to the question, loading older messages if needed. */
  onShowInThread?: (seq: number) => Promise<void>;
}) {
  // The question whose message is being loaded for "在讨论中查看" (older pages can take a moment).
  const [locating, setLocating] = useState<number | null>(null);
  const forHumans = questions.filter((q) => q.waiting_on_humans.length > 0).length;
  const [open, setOpen] = useState(false);
  // Questions whose full text is shown; a click on a row toggles it.
  const [shown, setShown] = useState<Set<number>>(() => new Set());
  const toggle = (seq: number) =>
    setShown((cur) => {
      const next = new Set(cur);
      if (!next.delete(seq)) next.add(seq);
      return next;
    });
  if (questions.length === 0) return null;
  const isOffline = (target: string) => {
    const matching = members.filter((m) => m.participant_id === target || m.role === target);
    return matching.length === 0 || matching.every((m) => m.status === 'offline');
  };
  const blocked = questions.filter((q) =>
    q.waiting_on.some((t) => !q.waiting_on_humans.includes(t) && isOffline(t)),
  ).length;
  return (
    <details
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
      className={cx(
        'shrink-0 overflow-hidden rounded-card bg-surface shadow-card',
        forHumans > 0 && 'shadow-[inset_3px_0_0_var(--c-orange-dot),var(--shadow-card)]',
      )}
    >
      <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 px-4 py-2 text-[13px] font-semibold select-none hover:bg-fill [&::-webkit-details-marker]:hidden">
        <ChevronRight
          className={cx('size-3.5 shrink-0 text-label-3 transition-transform', open && 'rotate-90')}
          strokeWidth={2.4}
          aria-hidden
        />
        待回答的问题
        <Badge tone={forHumans > 0 ? 'orange' : 'gray'} className="tabular-nums">
          {questions.length}
        </Badge>
        {forHumans > 0 && (
          <span className="text-[12px] font-normal text-orange">其中 {forHumans} 个在等人回答</span>
        )}
        {blocked > 0 && (
          <span className="text-[12px] font-normal text-label-3">{blocked} 个在等不在线的成员</span>
        )}
        <span className="ml-auto text-[12px] font-normal text-label-3">
          {open ? '收起' : '展开查看并回复'}
        </span>
      </summary>
      <ul className="relative max-h-[40vh] divide-y divide-separator overflow-y-auto border-t border-separator">
        {questions.map((q) => {
          const expanded = shown.has(q.seq);
          return (
            <li key={q.seq} className="text-[12px]">
              {/* Sticky while its text is open, so the actions stay in reach of a long question. */}
              <div
                className={cx(
                  'flex items-center gap-2 bg-surface py-1.5 pr-3 pl-4',
                  expanded && 'sticky top-0 z-10 border-b border-separator',
                )}
              >
                <button
                  type="button"
                  onClick={() => toggle(q.seq)}
                  aria-expanded={expanded}
                  className="-my-1 flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 rounded-[6px] py-1 text-left hover:text-label"
                  title={expanded ? '收起全文' : '查看完整问题'}
                >
                  <ChevronRight
                    className={cx(
                      'size-3.5 shrink-0 text-label-3 transition-transform',
                      expanded && 'rotate-90',
                    )}
                    strokeWidth={2.4}
                    aria-hidden
                  />
                  <span className="tabular-nums text-label-4">#{q.seq}</span>
                  <span className="text-label-2">{q.sender} 问</span>
                  {q.waiting_on.map((t) => (
                    <Target
                      key={t}
                      label={targetLabel(t, members)}
                      human={q.waiting_on_humans.includes(t)}
                      offline={!q.waiting_on_humans.includes(t) && isOffline(t)}
                    />
                  ))}
                  {!expanded && (
                    <span className="min-w-0 flex-1 basis-40 truncate text-label-3">
                      {q.content.length > EXCERPT ? `${q.content.slice(0, EXCERPT)}…` : q.content}
                    </span>
                  )}
                </button>
                {onReply && (
                  <Button
                    variant="tinted"
                    size="sm"
                    className="!h-6 !px-2 !text-[12px]"
                    onClick={() => onReply(q)}
                    title="在下方发言框回复这个问题（回复后问题即关闭）"
                  >
                    <Reply className="size-3.5" strokeWidth={2.2} />
                    回复
                  </Button>
                )}
                {onShowInThread && (
                  <IconButton
                    label="在讨论中查看"
                    size="sm"
                    disabled={locating !== null}
                    onClick={() => {
                      setLocating(q.seq);
                      void onShowInThread(q.seq).finally(() => setLocating(null));
                    }}
                  >
                    {locating === q.seq ? (
                      <LoaderCircle className="size-3.5 animate-spin" strokeWidth={2.2} />
                    ) : (
                      <MessageSquareText className="size-3.5" strokeWidth={2.2} />
                    )}
                  </IconButton>
                )}
              </div>
              {expanded && (
                <div className="px-4 pt-2 pb-3 pl-9">
                  <Markdown text={q.content} />
                  {onReply && (
                    <Button variant="tinted" size="sm" className="mt-2" onClick={() => onReply(q)}>
                      <Reply className="size-3.5" strokeWidth={2.2} />
                      回复这个问题
                    </Button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </details>
  );
}

function Target({ label, human, offline }: { label: string; human: boolean; offline: boolean }) {
  return (
    <Badge
      tone={human ? 'orange' : 'gray'}
      className={offline ? 'opacity-60' : undefined}
      title={human ? '没有对应的 agent，等人在这里回答' : offline ? '不在线' : undefined}
    >
      {label}
      {human && '（等人回答）'}
    </Badge>
  );
}
