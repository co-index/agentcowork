import { forwardRef, type ButtonHTMLAttributes } from 'react';
import { cx } from './cx';

export type ButtonVariant =
  'primary' | 'secondary' | 'tinted' | 'destructive' | 'warning' | 'plain';
export type ButtonSize = 'sm' | 'md' | 'lg';

const VARIANTS: Record<ButtonVariant, string> = {
  primary: 'bg-accent text-white hover:bg-accent-hover',
  secondary: 'bg-fill text-label hover:bg-fill-2 active:bg-fill-3',
  tinted: 'bg-accent/12 text-accent hover:bg-accent/18',
  destructive: 'bg-red/10 text-red hover:bg-red/16',
  warning: 'bg-orange/10 text-orange hover:bg-orange/16',
  plain: 'text-accent hover:bg-fill',
};

const SIZES: Record<ButtonSize, string> = {
  sm: 'h-7 gap-1 rounded-[7px] px-2.5 text-[13px]',
  md: 'h-8 gap-1.5 rounded-control px-3.5 text-sm',
  lg: 'h-10 gap-2 rounded-[10px] px-5 text-[15px]',
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

/** Apple-style push button: feedback on press (scale), not only on release. */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'secondary', size = 'md', className, type = 'button', ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      className={cx(
        'inline-flex shrink-0 items-center justify-center font-medium whitespace-nowrap select-none',
        'transition-[background-color,transform,opacity] duration-100 ease-out active:scale-[0.97]',
        'disabled:pointer-events-none disabled:opacity-40',
        VARIANTS[variant],
        SIZES[size],
        className,
      )}
      {...rest}
    />
  );
});

/** Round icon-only button (close, more, send). */
export const IconButton = forwardRef<
  HTMLButtonElement,
  ButtonHTMLAttributes<HTMLButtonElement> & {
    label: string;
    variant?: ButtonVariant;
    size?: 'sm' | 'md';
  }
>(function IconButton(
  { label, variant = 'plain', size = 'md', className, type = 'button', ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      aria-label={label}
      title={label}
      className={cx(
        'inline-flex shrink-0 items-center justify-center rounded-full select-none',
        'transition-[background-color,transform,opacity] duration-100 ease-out active:scale-[0.94]',
        'disabled:pointer-events-none disabled:opacity-40',
        variant === 'plain' ? 'text-label-3 hover:bg-fill hover:text-label' : VARIANTS[variant],
        size === 'sm' ? 'size-6' : 'size-8',
        className,
      )}
      {...rest}
    />
  );
});
