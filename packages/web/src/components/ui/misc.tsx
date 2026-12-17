import type { HTMLAttributes, ReactNode } from 'react';
import { cx } from './cx';

export type Tone =
  'gray' | 'blue' | 'green' | 'orange' | 'red' | 'purple' | 'teal' | 'pink' | 'indigo';

const TINTS: Record<Tone, string> = {
  gray: 'bg-fill text-label-2',
  blue: 'bg-blue/12 text-blue',
  green: 'bg-green/12 text-green',
  orange: 'bg-orange/12 text-orange',
  red: 'bg-red/12 text-red',
  purple: 'bg-purple/12 text-purple',
  teal: 'bg-teal/12 text-teal',
  pink: 'bg-pink/12 text-pink',
  indigo: 'bg-indigo/12 text-indigo',
};

const SOLIDS: Record<Tone, string> = {
  gray: 'bg-label-3',
  blue: 'bg-blue',
  green: 'bg-green',
  orange: 'bg-orange',
  red: 'bg-red',
  purple: 'bg-purple',
  teal: 'bg-teal',
  pink: 'bg-pink',
  indigo: 'bg-indigo',
};

const ROLE_TONES: Tone[] = ['blue', 'green', 'orange', 'purple', 'teal', 'pink', 'indigo'];

/** Stable tone per role, so a role has the same color everywhere. */
export function roleTone(role: string): Tone {
  let h = 0;
  for (const ch of role) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return ROLE_TONES[h % ROLE_TONES.length]!;
}

/**
 * Small tinted label: roles, kinds, states. Never wider than its container: long text (e.g. a
 * handle like backend.payments-service-build) is cut with an ellipsis, the full text in a tooltip.
 */
export function Badge({
  tone = 'gray',
  className,
  children,
  title,
  ...rest
}: HTMLAttributes<HTMLSpanElement> & { tone?: Tone }) {
  return (
    <span
      className={cx(
        'inline-flex h-[18px] max-w-full min-w-0 items-center rounded-[5px] px-1.5 text-[11px] leading-none font-medium whitespace-nowrap',
        TINTS[tone],
        className,
      )}
      title={title ?? (typeof children === 'string' ? children : undefined)}
      {...rest}
    >
      <span className="min-w-0 truncate">{children}</span>
    </span>
  );
}

export type DotState =
  'listening' | 'working' | 'idle' | 'offline' | 'left' | 'web' | 'live' | 'off' | 'away';

const DOTS: Record<DotState, string> = {
  listening: 'bg-green-dot',
  working: 'bg-orange-dot',
  idle: 'bg-red-dot',
  offline: 'bg-label-4',
  left: 'bg-label-4',
  web: 'bg-blue',
  live: 'bg-green-dot',
  off: 'bg-label-4',
  away: 'bg-yellow-400',
};

/** Presence dot. "working" breathes slowly; reduced-motion users get a static dot. */
export function Dot({ state, className }: { state: DotState; className?: string }) {
  return (
    <span
      aria-hidden
      className={cx(
        'inline-block size-2 shrink-0 rounded-full',
        DOTS[state],
        state === 'working' && 'motion-safe:animate-pulse',
        className,
      )}
    />
  );
}

/** Round avatar with initials, tinted by role. */
export function Avatar({ name, role, size = 28 }: { name: string; role?: string; size?: number }) {
  const tone = role ? roleTone(role) : 'gray';
  const initial = ([...name.replace(/^[^\p{L}\p{N}]+/u, '')][0] ?? '?').toUpperCase();
  return (
    <span
      aria-hidden
      style={{ width: size, height: size, fontSize: size * 0.42 }}
      className={cx(
        'inline-flex shrink-0 items-center justify-center rounded-full font-semibold text-white',
        SOLIDS[tone],
      )}
    >
      {initial}
    </span>
  );
}

/** White rounded surface (inset grouped list / card). */
export function Card({ className, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cx('rounded-card bg-surface shadow-card', className)} {...rest} />;
}

/** Small uppercase-free section heading used above grouped content. */
export function SectionTitle({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="mb-1.5 flex items-center justify-between px-1">
      <h2 className="text-[12px] font-semibold text-label-2">{children}</h2>
      {action}
    </div>
  );
}

/** Inline status line under a form: success, warning or error. */
export function Note({ tone = 'gray', children }: { tone?: Tone; children: ReactNode }) {
  const color = tone === 'gray' ? 'text-label-2' : TINTS[tone].split(' ')[1];
  return <p className={cx('text-[12px]', color)}>{children}</p>;
}
