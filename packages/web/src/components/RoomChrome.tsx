import { ChevronLeft, ChevronsLeft, ChevronsRight } from 'lucide-react';
import type { ReactNode } from 'react';
import { cx } from './ui/cx';
import { SectionTitle } from './ui/misc';
import { Segmented } from './ui/segmented';

/** Which column narrow screens show; from 1280px all three columns are visible. */
export type Tab = 'thread' | 'board' | 'room';

/** A folded side column: a thin labelled strip at its edge; a click unfolds it. */
export function Rail({
  side,
  label,
  onExpand,
}: {
  side: 'left' | 'right';
  label: string;
  onExpand: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onExpand}
      title={`展开${label}`}
      aria-label={`展开${label}`}
      style={{ order: side === 'left' ? 0 : 4 }}
      className={cx(
        'group flex min-h-0 flex-col items-center gap-3 bg-sidebar py-3 text-label-3 transition-colors',
        'hover:bg-fill hover:text-label',
        side === 'left' ? 'border-r border-separator' : 'border-l border-separator',
      )}
    >
      <span className="flex size-6 items-center justify-center rounded-full group-hover:bg-fill-2">
        {side === 'left' ? (
          <ChevronsRight className="size-3.5" strokeWidth={2.2} />
        ) : (
          <ChevronsLeft className="size-3.5" strokeWidth={2.2} />
        )}
      </span>
      <span className="text-[12px] font-medium tracking-[0.15em] [writing-mode:vertical-rl]">
        {label}
      </span>
    </button>
  );
}

export function BackLink() {
  return (
    <a
      href="#/"
      className="inline-flex h-8 shrink-0 items-center gap-0.5 rounded-[8px] pr-2 pl-1 text-[13px] font-medium text-accent transition-colors hover:bg-fill active:scale-[0.97]"
    >
      <ChevronLeft className="size-4" strokeWidth={2.4} />
      房间
    </a>
  );
}

export function SideSection({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section>
      <SectionTitle action={action}>{title}</SectionTitle>
      {children}
    </section>
  );
}

/**
 * Column switcher below 1280px. Below 1024px it picks the single visible column; from 1024px
 * the thread is always shown and the switch picks the right column (board or room status).
 */
export function Tabs({
  mid,
  tab,
  onChange,
  memberCount,
}: {
  mid: boolean;
  tab: Tab;
  onChange: (tab: Tab) => void;
  memberCount: number;
}) {
  const room = { value: 'room' as const, label: `阶段与成员 ${memberCount}` };
  return (
    <nav
      className={cx(
        'flex shrink-0 border-b border-separator bg-canvas px-3 py-2',
        mid ? 'justify-end' : 'justify-center',
      )}
      aria-label="切换栏目"
    >
      {mid ? (
        // From 1024px the thread stays visible; the switch picks the right column.
        <Segmented
          aria-label="右栏内容"
          size="sm"
          value={tab === 'room' ? 'room' : 'board'}
          onChange={onChange}
          items={[{ value: 'board', label: '结论板' }, room]}
        />
      ) : (
        <Segmented
          aria-label="切换栏目"
          size="sm"
          value={tab}
          onChange={onChange}
          items={[{ value: 'thread', label: '讨论' }, { value: 'board', label: '结论板' }, room]}
        />
      )}
    </nav>
  );
}
