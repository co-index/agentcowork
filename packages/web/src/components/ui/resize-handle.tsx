import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { cx } from './cx';

/**
 * Drag handle on the border between two columns. Tracks the pointer 1:1 from where it was
 * grabbed (pointer capture keeps it tracking outside the handle), shows the change live, and
 * commits on release. Double-click resets; arrow keys nudge when focused.
 */
export function ResizeHandle({
  label,
  edge,
  width,
  min,
  max,
  onResize,
  onReset,
}: {
  label: string;
  /** Which side of the handle the resized column is on. */
  edge: 'left' | 'right';
  /** Current width of the resized column, in px. */
  width: () => number;
  min: number;
  /** Largest allowed width right now (depends on the window and the other column). */
  max: () => number;
  /** Live updates while dragging (commit = false), then once on release (commit = true). */
  onResize: (width: number, commit: boolean) => void;
  onReset: () => void;
}) {
  const start = useRef<{ x: number; w: number; max: number } | null>(null);
  const [active, setActive] = useState(false);
  const clamp = (w: number, hi: number) =>
    Math.round(Math.min(Math.max(w, min), Math.max(min, hi)));
  // Dragging right grows a column on the left of the handle and shrinks one on its right.
  const sign = edge === 'left' ? 1 : -1;

  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    start.current = { x: e.clientX, w: width(), max: max() };
    setActive(true);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const s = start.current;
    if (!s) return;
    onResize(clamp(s.w + sign * (e.clientX - s.x), s.max), false);
  };
  const up = (e: PointerEvent<HTMLDivElement>) => {
    const s = start.current;
    if (!s) return;
    start.current = null;
    setActive(false);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    onResize(clamp(s.w + sign * (e.clientX - s.x), s.max), true);
  };
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 64 : 16;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      const dir = e.key === 'ArrowRight' ? 1 : -1;
      onResize(clamp(width() + sign * dir * step, max()), true);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      onReset();
    }
  };

  return (
    <div className="relative z-20 h-full w-0">
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={label}
        aria-valuemin={min}
        aria-valuenow={Math.round(width())}
        tabIndex={0}
        title={`${label}：拖动调整宽度，双击恢复默认`}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        onDoubleClick={onReset}
        onKeyDown={key}
        className="group absolute inset-y-0 -left-[4px] w-[9px] cursor-col-resize touch-none outline-none"
      >
        <span
          aria-hidden
          className={cx(
            'absolute inset-y-0 left-[4px] w-px transition-[background-color,box-shadow] duration-100',
            active
              ? 'bg-accent shadow-[0_0_0_1px_var(--c-accent)]'
              : 'bg-transparent group-hover:bg-accent/70 group-focus-visible:bg-accent',
          )}
        />
      </div>
    </div>
  );
}
