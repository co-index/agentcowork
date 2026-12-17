import * as TG from '@radix-ui/react-toggle-group';
import type { ReactNode } from 'react';
import { cx } from './cx';

/** iOS / macOS segmented control: a sunken track with a raised white thumb on the chosen item. */
export function Segmented<T extends string>({
  value,
  onChange,
  items,
  className,
  size = 'md',
  ...aria
}: {
  value: T;
  onChange: (value: T) => void;
  items: { value: T; label: ReactNode }[];
  className?: string;
  size?: 'sm' | 'md';
  'aria-label': string;
}) {
  return (
    <TG.Root
      type="single"
      value={value}
      // Radix sends "" when the active item is pressed again; a segmented control stays put.
      onValueChange={(v) => v && onChange(v as T)}
      aria-label={aria['aria-label']}
      className={cx('inline-flex rounded-[9px] bg-fill p-0.5', className)}
    >
      {items.map((item) => (
        <TG.Item
          key={item.value}
          value={item.value}
          className={cx(
            'flex-1 rounded-[7px] font-medium whitespace-nowrap text-label-2 outline-none',
            'transition-[background-color,color,box-shadow] duration-150 ease-out',
            'hover:text-label data-[state=on]:bg-surface data-[state=on]:text-label data-[state=on]:shadow-[0_1px_3px_rgb(0_0_0/0.12),0_0_0_0.5px_rgb(0_0_0/0.04)]',
            'dark:data-[state=on]:bg-fill-3',
            size === 'sm' ? 'h-6 px-2.5 text-[12px]' : 'h-7 px-3 text-[13px]',
          )}
        >
          {item.label}
        </TG.Item>
      ))}
    </TG.Root>
  );
}
