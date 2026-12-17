import type { BoardSectionView } from '@agentcowork/shared';
import { Copy, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { RoomDetail } from '../lib/api';
import {
  buildDevelopmentTask,
  copyText,
  seatLabel,
  type TaskAvailability,
} from '../lib/development';
import { Button, IconButton } from './ui/button';
import { fieldClass } from './ui/field';
import { Card } from './ui/misc';
import { Select } from './ui/select';

type Member = RoomDetail['members'][number];
type Room = RoomDetail['room'];

export interface CopiedTask {
  label: string;
  text: string;
  /** null while the clipboard write is pending. */
  copied: boolean | null;
}

/** State behind the copy control: builds the brief for one member and writes it to the clipboard. */
export function useDevTask(slug: string, room: Room, sections: Record<string, BoardSectionView>) {
  const [task, setTask] = useState<CopiedTask | null>(null);
  const copy = async (member: Member) => {
    const text = buildDevelopmentTask({ slug, type: room.type, member, board: sections });
    const label = seatLabel(member);
    setTask({ label, text, copied: null });
    const copied = await copyText(text);
    setTask((cur) => (cur?.text === text ? { label, text, copied } : cur));
  };
  return { task, copy, close: () => setTask(null) };
}

/**
 * "复制开发任务" in the board header. Offered for one specific member: a single candidate gets a
 * plain button, several (same role in different repositories) get a menu, never a silent pick.
 * Nothing is written to the room.
 */
export function DevTaskControl({
  availability,
  side,
  onCopy,
}: {
  availability: TaskAvailability;
  /** Side (handle) the board is filtered to, "" for all. */
  side: string;
  onCopy: (member: Member) => void;
}) {
  // Remounts the menu after a pick, so it shows its placeholder again and the same entry works twice.
  const [picks, setPicks] = useState(0);
  if (availability.kind === 'hidden') return null;
  if (availability.kind === 'disabled') {
    return (
      <span title={availability.reason} className="shrink-0">
        <Button
          variant="tinted"
          size="sm"
          disabled
          aria-label={`复制开发任务（${availability.reason}）`}
        >
          <Copy className="size-3.5" strokeWidth={2.2} />
          复制开发任务
        </Button>
      </span>
    );
  }
  const candidates = side
    ? availability.members.filter((m) => (m.handle ?? m.role) === side)
    : availability.members;
  if (candidates.length === 0) return null;
  if (candidates.length === 1) {
    const only = candidates[0]!;
    return (
      <Button
        variant="tinted"
        size="sm"
        onClick={() => onCopy(only)}
        title={`为 ${seatLabel(only)} 复制一份开发任务，粘贴到新的开发会话；不会写入房间`}
      >
        <Copy className="size-3.5" strokeWidth={2.2} />
        复制开发任务
      </Button>
    );
  }
  return (
    <Select
      key={picks}
      aria-label="复制开发任务"
      size="sm"
      value=""
      placeholder="复制开发任务…"
      onChange={(id) => {
        const member = candidates.find((m) => m.participant_id === id);
        // After the menu closes and gives focus back: the plain-HTTP copy fallback needs focus.
        if (member) setTimeout(() => onCopy(member), 0);
        setPicks((n) => n + 1);
      }}
      options={candidates.map((m) => ({ value: m.participant_id, label: seatLabel(m) }))}
      className="max-w-[12rem]"
    />
  );
}

/** What was copied, with the text selectable by hand when the clipboard is refused. */
export function DevTaskPanel({ task, onClose }: { task: CopiedTask; onClose: () => void }) {
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (task.copied === false) area.current?.select();
  }, [task.copied, task.text]);
  return (
    <Card className="mx-4 mt-2 max-h-[45%] shrink-0 space-y-2 overflow-auto p-3 [overflow-wrap:anywhere]">
      <div className="flex items-start gap-2">
        <p
          role="status"
          className={`min-w-0 flex-1 text-[12px] ${task.copied === false ? 'font-medium text-red' : 'text-label-2'}`}
        >
          {task.copied === null
            ? '正在复制…'
            : task.copied
              ? `已复制「${task.label}」的开发任务。粘贴到新的开发会话，由你授权范围后再开始；完成后把它的汇报转给房间里的原会话。它是独立开发者，不带席位凭据。`
              : '没能写入剪贴板，请在下面选中全部文字手动复制（Cmd/Ctrl + C）。'}
          <span className="text-label-3"> 复制不会启动开发或更改房间。</span>
        </p>
        <IconButton label="关闭" size="sm" onClick={onClose}>
          <X className="size-3.5" strokeWidth={2.2} />
        </IconButton>
      </div>
      <textarea
        ref={area}
        readOnly
        rows={8}
        value={task.text}
        onFocus={(e) => e.currentTarget.select()}
        aria-label="开发任务文本"
        className={`${fieldClass} font-mono text-[12px]`}
      />
    </Card>
  );
}
