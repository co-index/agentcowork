import * as RS from '@radix-ui/react-select';
import { Check, ChevronsUpDown } from 'lucide-react';
import type { ReactNode } from 'react';
import { cx } from './cx';

export interface SelectOption {
  value: string;
  label: ReactNode;
  /** Secondary text after the label, e.g. "离线". */
  hint?: string;
  disabled?: boolean;
}

/** Radix cannot hold an empty value; this stands in for "".  */
const EMPTY = '__empty__';

/**
 * macOS-style pop-up button: a filled control with an up/down chevron that opens a floating,
 * translucent menu anchored to it.
 */
export function Select({
  value,
  onChange,
  options,
  placeholder,
  disabled,
  size = 'md',
  className,
  ...aria
}: {
  value: string;
  onChange: (value: string) => void;
  options: SelectOption[];
  placeholder?: string;
  disabled?: boolean;
  size?: 'sm' | 'md';
  className?: string;
  'aria-label': string;
}) {
  const toRadix = (v: string) => (v === '' ? EMPTY : v);
  return (
    <RS.Root
      value={value === '' && !options.some((o) => o.value === '') ? undefined : toRadix(value)}
      onValueChange={(v) => onChange(v === EMPTY ? '' : v)}
      disabled={disabled}
    >
      <RS.Trigger
        aria-label={aria['aria-label']}
        className={cx(
          'group inline-flex min-w-0 items-center justify-between gap-1.5 rounded-control bg-fill text-label outline-none',
          'transition-[background-color,transform] duration-100 hover:bg-fill-2 active:scale-[0.98]',
          'focus-visible:shadow-[0_0_0_3px_color-mix(in_srgb,var(--c-accent)_35%,transparent)]',
          'disabled:pointer-events-none disabled:opacity-50 data-[placeholder]:text-label-3',
          size === 'sm' ? 'h-7 pr-1.5 pl-2.5 text-[13px]' : 'h-8 pr-2 pl-3 text-sm',
          className,
        )}
      >
        <span className="min-w-0 truncate">
          <RS.Value placeholder={placeholder} />
        </span>
        <RS.Icon>
          <ChevronsUpDown className="size-3.5 shrink-0 text-label-3" strokeWidth={2.2} />
        </RS.Icon>
      </RS.Trigger>
      <RS.Portal>
        <RS.Content
          position="popper"
          sideOffset={6}
          collisionPadding={12}
          className={cx(
            'z-50 max-h-[min(22rem,var(--radix-select-content-available-height))] min-w-[var(--radix-select-trigger-width)] overflow-hidden',
            'rounded-[10px] bg-elevated/85 p-1 shadow-pop backdrop-blur-xl backdrop-saturate-150',
            'origin-[var(--radix-select-content-transform-origin)] animate-menu-in',
          )}
        >
          <RS.Viewport>
            {options.map((o) => (
              <RS.Item
                key={o.value}
                value={toRadix(o.value)}
                disabled={o.disabled}
                className={cx(
                  'relative flex cursor-default items-center gap-2 rounded-[6px] py-1.5 pr-3 pl-7 text-sm text-label outline-none select-none',
                  'data-[highlighted]:bg-accent data-[highlighted]:text-white',
                  'data-[disabled]:text-label-4',
                )}
              >
                <RS.ItemIndicator className="absolute left-2 inline-flex">
                  <Check className="size-3.5" strokeWidth={2.6} />
                </RS.ItemIndicator>
                <RS.ItemText>{o.label}</RS.ItemText>
                {o.hint && <span className="ml-auto pl-4 text-[12px] opacity-60">{o.hint}</span>}
              </RS.Item>
            ))}
          </RS.Viewport>
        </RS.Content>
      </RS.Portal>
    </RS.Root>
  );
}
