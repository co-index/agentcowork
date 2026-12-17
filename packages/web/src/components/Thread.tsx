import type { MessageView } from '@agentcowork/shared';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { RoomDetail } from '../lib/api';
import { Check, Reply } from 'lucide-react';
import { groupNotices, relativeTime } from '../lib/format';
import { Markdown } from './Markdown';
import { Button } from './ui/button';
import { cx } from './ui/cx';
import { Avatar, Badge, Card, roleTone, type Tone } from './ui/misc';
import { Select } from './ui/select';

const KIND_TONES: Record<string, Tone> = {
  question: 'blue',
  answer: 'green',
  proposal: 'purple',
  objection: 'red',
  decision: 'indigo',
  report: 'teal',
};

const KIND_LABELS: Record<string, string> = {
  report: '报告',
  question: '提问',
  answer: '回答',
  proposal: '方案',
  objection: '反对',
  decision: '决定',
};

interface Props {
  messages: MessageView[];
  members: RoomDetail['members'];
  hasOlder: boolean;
  onLoadOlder: () => void;
  /** Starts a human reply to a question (resolves it, design 9.2). */
  onReply?: (m: MessageView) => void;
  /** Pinned above the messages, e.g. the pending questions. */
  banner?: ReactNode;
}

export function Thread({ messages, members, hasOlder, onLoadOlder, onReply, banner }: Props) {
  const [role, setRole] = useState('');
  const roleOf = useMemo(() => new Map(members.map((m) => [m.participant_id, m.role])), [members]);
  /** Agents: their member's role; humans: the role they chose when speaking. */
  const roleFor = (m: MessageView) =>
    (m.participant_id ? roleOf.get(m.participant_id) : undefined) ?? m.sender_role ?? undefined;
  const roles = useMemo(
    () => [
      ...new Set([
        ...members.map((m) => m.role),
        ...messages.flatMap((m) => (m.sender_role ? [m.sender_role] : [])),
      ]),
    ],
    [members, messages],
  );
  const visible = role ? messages.filter((m) => roleFor(m) === role) : messages;

  // Stick to the bottom while the reader is already there.
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  useEffect(() => {
    const el = scroller.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [visible.length]);

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-canvas">
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-separator px-4">
        <h2 className="text-[13px] font-semibold">讨论</h2>
        <Select
          size="sm"
          aria-label="按角色筛选"
          value={role}
          onChange={setRole}
          options={[
            { value: '', label: '全部角色' },
            ...roles.map((r) => ({ value: r, label: r })),
          ]}
        />
      </div>
      {banner}
      <div
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
        className="relative flex min-h-0 flex-1 flex-col gap-[10px] overflow-y-auto px-4 py-3 [&>*]:mx-auto [&>*]:w-full [&>*]:max-w-[56rem] [&>*]:shrink-0"
      >
        {hasOlder && !role && (
          <Button variant="plain" size="sm" onClick={onLoadOlder} className="mx-auto !w-auto">
            加载更早的消息
          </Button>
        )}
        {groupNotices(visible).map((item) =>
          Array.isArray(item) ? (
            <NoticeGroup key={item[0]!.seq} notices={item} />
          ) : (
            <MessageItem key={item.seq} m={item} role={roleFor(item)} onReply={onReply} />
          ),
        )}
        {visible.length === 0 && <p className="text-center text-sm text-label-3">暂无消息</p>}
      </div>
    </section>
  );
}

function MessageItem({
  m,
  role,
  onReply,
}: {
  m: MessageView;
  role?: string;
  onReply?: (m: MessageView) => void;
}) {
  if (m.sender_type === 'system') return <Notice m={m} />;
  const human = m.sender_type === 'human';
  return (
    <Card
      id={`msg-${m.seq}`}
      className={cx(
        'scroll-mt-3 px-4 py-3',
        human && 'bg-orange/[0.06]',
        !human && m.kind === 'objection' && 'shadow-[inset_3px_0_0_var(--c-red-dot)]',
      )}
    >
      <header className="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px]">
        <Avatar name={m.sender} role={role} size={22} />
        <span className="text-[13px] font-semibold text-label">{m.sender}</span>
        {human && <Badge tone="orange">人类</Badge>}
        {role && <Badge tone={roleTone(role)}>{role}</Badge>}
        {KIND_LABELS[m.kind] && (
          <Badge tone={KIND_TONES[m.kind] ?? 'gray'}>{KIND_LABELS[m.kind]}</Badge>
        )}
        {m.reply_to_seq && <span className="text-label-3">回复 #{m.reply_to_seq}</span>}
        {m.mentions.length > 0 && (
          <span className="text-label-3">
            {m.mentions.map((t) => `@${t.replace(/^@/, '')}`).join(' ')}
          </span>
        )}
        {m.ready && (
          <span className="inline-flex items-center gap-0.5 text-green">
            <Check className="size-3.5" strokeWidth={2.4} aria-hidden />
            <span className="sr-only">ready</span>
          </span>
        )}
        <time className="ml-auto text-label-3" dateTime={m.created_at} title={m.created_at}>
          {relativeTime(m.created_at)}
        </time>
        <span className="tabular-nums text-label-4">#{m.seq}</span>
      </header>
      <Markdown text={m.content} />
      {m.evidence.length > 0 && (
        <ul className="mt-2 space-y-0.5 rounded-[8px] bg-fill px-3 py-2 font-mono text-[12px] text-label-2">
          {m.evidence.map((e, i) => (
            <li key={i} className="break-all">
              {e.repo ? `${e.repo}:` : ''}
              {e.path}
              {e.lines ? `#${e.lines}` : ''}
              {e.commit ? ` @ ${e.commit.slice(0, 8)}` : ''}
            </li>
          ))}
        </ul>
      )}
      {m.kind === 'question' && onReply && (
        <div className="mt-2 flex">
          <Button variant="plain" size="sm" onClick={() => onReply(m)} className="-ml-2.5">
            <Reply className="size-4" strokeWidth={2} aria-hidden />
            回复
          </Button>
        </div>
      )}
    </Card>
  );
}

function NoticeGroup({ notices }: { notices: MessageView[] }) {
  const [open, setOpen] = useState(false);
  if (open) {
    return (
      <div className="space-y-1">
        {notices.map((m) => (
          <Notice key={m.seq} m={m} />
        ))}
        <button
          onClick={() => setOpen(false)}
          className="mx-auto block text-[12px] text-label-3 hover:text-label-2"
        >
          收起
        </button>
      </div>
    );
  }
  const first = notices[0]!;
  const last = notices[notices.length - 1]!;
  return (
    <button
      onClick={() => setOpen(true)}
      className="mx-auto !w-auto rounded-full bg-fill px-3 py-1 text-[12px] text-label-3 hover:bg-fill-2 hover:text-label-2"
    >
      {notices.length} 条房间通知（#{first.seq}–#{last.seq}）
    </button>
  );
}

/** A system message: one muted line, the full text on click. */
function Notice({ m }: { m: MessageView }) {
  const [open, setOpen] = useState(false);
  return (
    <button
      id={`msg-${m.seq}`}
      onClick={() => setOpen(!open)}
      className="flex w-full justify-center gap-2 text-center text-[12px] text-label-3"
      title={open ? undefined : m.content}
    >
      <span className="tabular-nums text-label-4">#{m.seq}</span>
      <span className={`min-w-0 ${open ? 'whitespace-pre-wrap' : 'truncate'}`}>{m.content}</span>
    </button>
  );
}
