import type { FeedbackStatus } from '@agentcowork/shared';

/** Release number like "0.15.0"; used for fixed_in on feedback (design 7.3.2). */
export const FIXED_IN_RE = /^\d+\.\d+\.\d+$/;

/** Parses major.minor.patch, ignoring any pre-release or build suffix; null when not semver. */
export function parseSemver(version: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Negative, zero or positive like a sort comparator; null when either side is not semver. */
export function compareSemver(a: string, b: string): number | null {
  const x = parseSemver(a);
  const y = parseSemver(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) {
    if (x[i]! !== y[i]!) return x[i]! - y[i]!;
  }
  return 0;
}

/**
 * Whether a new event reopens an aggregate (design 7.3.2): resolved always does, wontfix never,
 * fixed only for events from a hub at or above `fixedIn` (any event when `fixedIn` is empty).
 */
export function reopensOn(
  status: FeedbackStatus,
  fixedIn: string | null,
  eventHubVersion: string,
): boolean {
  if (status === 'resolved') return true;
  if (status !== 'fixed') return false;
  if (!fixedIn) return true;
  const cmp = compareSemver(eventHubVersion, fixedIn);
  return cmp !== null && cmp >= 0;
}
