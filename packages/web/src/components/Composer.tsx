import type { MessageView } from '@agentcowork/shared';
import { ArrowUp, CornerUpLeft, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { ApiError, type Api } from '../lib/api';
import { CONNECT_ROLES } from '../lib/connect';
import { replyRole } from '../lib/format';
import { IconButton } from './ui/button';
import { cx } from './ui/cx';
import { fieldClass } from './ui/field';
import { Note } from './ui/misc';
import { Segmented } from './ui/segmented';
import { Select } from './ui/select';

const KINDS = [
  { value: 'chat', label: '发言' },
  { value: 'question', label: '提问' },
  { value: 'answer', label: '回答' },
  { value: 'decision', label: '决定' },
];

export const NAME_KEY = 'agentcowork.name';
const ROLE_KEY = 'agentcowork.role';

export function stored(key: string): string {
  try {
    return localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

/** Human speaking in the room. Human messages wake every agent and lift a pause. */
export function Composer({
  api,
  name,
  onNameChange,
  slug,
  disabled,
  blocked,
  replyTo,
  replyTargets,
  onClearReply,
}: {
  api: Api;
  /** The human's name; shared with the host controls, so it lives in the room page. */
  name: string;
  onNameChange: (name: string) => void;
  slug: string;
  disabled: boolean;
  /** The hub link is down or restarting: keep the draft, hold sending until it is back. */
  blocked?: boolean;
  /** The question being answered; the reply carries reply_to_seq and resolves it. */
  replyTo?: MessageView | null;
  /** Who the question waits for (pending list), else its mentions; picks the reply's role. */
  replyTargets?: string[];
  onClearReply?: () => void;
}) {
  // The role the human speaks as (e.g. product), so agents know who is answering.
  const [role, setRole] = useState(() => stored(ROLE_KEY));
  const [content, setContent] = useState('');
  const [kind, setKind] = useState('chat');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!replyTo) return;
    setKind('answer');
    // Answer as the role the question is addressed to, e.g. product.
    setRole((cur) => replyRole(cur, replyTargets ?? replyTo.mentions));
    input.current?.focus();
    // Only on a new replyTo: re-running when replyTargets changes would undo a manual choice.
  }, [replyTo]);

  const send = async () => {
    if (!canSend) return;
    setBusy(true);
    setNotice(null);
    try {
      localStorage.setItem(NAME_KEY, name.trim());
      localStorage.setItem(ROLE_KEY, role);
    } catch {
      // ignore
    }
    try {
      // Handles like @frontend.mall-web name one member of a role (design 8.6).
      const mentions = [...content.matchAll(/(?:^|\s)@([\w:.-]+)/g)]
        .map((m) => m[1]!.replace(/\.+$/, ''))
        .map((m) => (m === 'all' ? '@all' : m));
      const res = await api.post(slug, {
        name: name.trim(),
        ...(role ? { role } : {}),
        content,
        kind,
        ...(mentions.length ? { mentions } : {}),
        ...(replyTo ? { reply_to_seq: replyTo.seq } : {}),
      });
      setContent((draft) => (draft === content ? '' : draft));
      if (replyTo) {
        setKind('chat');
        onClearReply?.();
      }
      if (res.redacted?.length) setNotice(`已自动脱敏：${res.redacted.join('、')}`);
    } catch (err) {
      setNotice(
        err instanceof ApiError && err.code === 'HUB_RESTARTING'
          ? '服务更新中，本次消息未发送。恢复后请手动发送。'
          : err instanceof ApiError && err.status < 500
            ? err.message
            : '发送结果未确认，请先核对讨论记录再重试。',
      );
    } finally {
      setBusy(false);
    }
  };

  const canSend = !disabled && !blocked && !busy && !!name.trim() && !!content.trim();
  return (
    <form
      className="shrink-0 space-y-2 border-t border-separator bg-chrome px-3 pt-2.5 pb-3 backdrop-blur-xl backdrop-saturate-150 [&>*]:mx-auto [&>*]:max-w-[56rem]"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <input
          className={cx(fieldClass, 'h-7 !w-28 shrink-0 py-0 text-[13px]')}
          placeholder="你的名字"
          value={name}
          onChange={(e) => onNameChange(e.target.value)}
          aria-label="你的名字"
          maxLength={64}
        />
        <Select
          aria-label="你的角色"
          size="sm"
          value={role}
          onChange={setRole}
          options={[
            { value: '', label: '不选角色' },
            ...CONNECT_ROLES.map((r) => ({ value: r.value, label: r.label })),
            ...(role && !CONNECT_ROLES.some((r) => r.value === role)
              ? [{ value: role, label: role }]
              : []),
          ]}
        />
        <Segmented aria-label="消息类型" size="sm" value={kind} onChange={setKind} items={KINDS} />
      </div>
      {replyTo && (
        <div className="flex items-center gap-2 rounded-[8px] bg-accent/10 py-1 pr-1 pl-2.5 text-[12px] text-accent">
          <CornerUpLeft className="size-3.5 shrink-0" strokeWidth={2.2} />
          <span className="min-w-0 flex-1 truncate">
            回复 #{replyTo.seq}（{replyTo.sender}）
          </span>
          <IconButton label="取消回复" size="sm" onClick={onClearReply}>
            <X className="size-3.5" strokeWidth={2.4} />
          </IconButton>
        </div>
      )}
      <div
        className={cx(
          'flex items-end gap-2 rounded-[18px] bg-surface py-1.5 pr-1.5 pl-3.5 shadow-[0_0_0_1px_var(--c-separator-strong)] transition-shadow',
          'focus-within:shadow-[0_0_0_1px_var(--c-accent),0_0_0_4px_color-mix(in_srgb,var(--c-accent)_22%,transparent)]',
          disabled && 'opacity-60',
        )}
      >
        <textarea
          ref={input}
          rows={2}
          className="max-h-60 min-h-[2.75rem] flex-1 resize-none bg-transparent py-1 text-sm text-label outline-none [field-sizing:content] placeholder:text-label-4"
          placeholder={disabled ? '房间已关闭' : '输入消息，⌘/Ctrl + Enter 发送'}
          value={content}
          disabled={disabled}
          onChange={(e) => setContent(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void send();
          }}
          maxLength={20000}
          aria-label="消息内容"
        />
        <IconButton
          type="submit"
          label="发送"
          variant="primary"
          disabled={!canSend}
          className="!size-7 !bg-accent !text-white disabled:!bg-fill-3"
        >
          <ArrowUp className="size-4" strokeWidth={2.6} />
        </IconButton>
      </div>
      {notice ? (
        <div className="px-1">
          <Note tone="orange">{notice}</Note>
        </div>
      ) : (
        !replyTo && (
          <p className="px-1 text-[11px] text-label-3">
            人类发言会唤醒所有 agent；用 @角色 指定对象，同角色有多个成员时用 @称呼 指定其中一个
          </p>
        )
      )}
    </form>
  );
}
