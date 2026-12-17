import { Check } from 'lucide-react';
import { STAGE_LABELS, stageProgress } from '../lib/format';
import { cx } from './ui/cx';

/** Vertical stage stepper for the room sidebar: done steps checked, the current one in accent. */
export function StageBar({ stages, current }: { stages: string[]; current: string }) {
  const { index, done } = stageProgress(stages, current);
  return (
    <ol className="relative" aria-label="阶段">
      {stages.map((stage, i) => {
        const state = done || i < index ? 'past' : i === index ? 'current' : 'future';
        const last = i === stages.length - 1;
        return (
          <li
            key={stage}
            aria-current={state === 'current' ? 'step' : undefined}
            className="relative flex items-center gap-3 py-[5px] pl-1"
          >
            {!last && (
              <span
                aria-hidden
                className={cx(
                  'absolute top-[19px] left-[11px] h-[calc(100%-10px)] w-px',
                  state === 'past' ? 'bg-accent/40' : 'bg-separator-strong',
                )}
              />
            )}
            <span
              aria-hidden
              className={cx(
                'relative z-10 flex size-[15px] shrink-0 items-center justify-center rounded-full',
                state === 'past' && 'bg-accent text-white',
                state === 'current' &&
                  'bg-surface shadow-[0_0_0_2px_var(--c-accent),0_0_0_5px_color-mix(in_srgb,var(--c-accent)_18%,transparent)]',
                state === 'future' &&
                  'bg-sidebar shadow-[inset_0_0_0_1.5px_var(--c-separator-strong)]',
              )}
            >
              {state === 'past' && <Check className="size-2.5" strokeWidth={3.5} />}
              {state === 'current' && <span className="size-[7px] rounded-full bg-accent" />}
            </span>
            <span
              className={cx(
                'text-[13px]',
                state === 'current' && 'font-semibold text-label',
                state === 'past' && 'text-label-2',
                state === 'future' && 'text-label-3',
              )}
            >
              {STAGE_LABELS[stage] ?? stage}
            </span>
          </li>
        );
      })}
    </ol>
  );
}
