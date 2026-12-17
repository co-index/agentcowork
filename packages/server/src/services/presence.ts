import { createHash } from 'node:crypto';
import type { PresenceView } from '@agentcowork/shared';
import { logEvent } from '../infra/log.js';
import type { Clock } from './ports.js';

/** A member waiting for its local user this long reads as "waiting a long time" (design 9.1.1). */
export const AWAY_OVERDUE_MS = 15 * 60 * 1000;
/** Protection from idle / unlistened diagnoses ends here; real activity decides after it. */
export const AWAY_PROTECT_MS = 60 * 60 * 1000;
/** A renewal later than this after an empty wait is worth a log line; normal ones are not. */
const SLOW_RENEWAL_MS = 5_000;

type Reason = 'renewing' | 'interrupted';

interface ReasonRecord {
  state: Reason;
  since: number;
  lastWaitAt: number;
}

interface AwayRecord {
  since: number;
  lastWaitAt?: number;
  /** What was last announced on the event bus: 0 on post, 1 once overdue. */
  announced: 0 | 1;
}

/** First 16 hex digits of the seat's hash: enough to correlate log lines, nothing to identify. */
export function seatHash(participantId: string): string {
  return createHash('sha256').update(participantId).digest('hex').slice(0, 16);
}

/**
 * In-process presence detail (design 9.1.1): why an agent that is not blocked in msg_wait is not,
 * and whether it announced it is waiting for its local user. Nothing here is persisted; after a hub
 * restart members simply have no presence until their next call. Mutators return whether the
 * visible presence changed, so the caller can publish it.
 */
export class PresenceTracker {
  private readonly reasons = new Map<string, ReasonRecord>();
  private readonly away = new Map<string, AwayRecord>();
  private readonly lastWait = new Map<string, number>();
  /** Latest wait per member: an older request finishing late must not overwrite a newer one. */
  private readonly latest = new Map<string, { ticket: number; at: number }>();
  private counter = 0;

  constructor(private readonly clock: Clock) {}

  /** A valid msg_wait starts: it clears the away flag and any reason, and becomes the latest. */
  begin(id: string): { ticket: number; changed: boolean } {
    const now = this.clock.now();
    const ticket = ++this.counter;
    const previous = this.latest.get(id);
    this.latest.set(id, { ticket, at: now });
    const reason = this.reasons.get(id);
    if (reason) {
      const gap = now - reason.since;
      if (reason.state === 'interrupted' || gap >= SLOW_RENEWAL_MS) {
        logEvent('wait_renewed', {
          seat: seatHash(id),
          from: reason.state,
          gap_ms: gap,
          ...(previous && { held_ms: Math.max(0, reason.since - previous.at) }),
        });
      }
    }
    const changed = this.clear(id, { keepTicket: true });
    return { ticket, changed };
  }

  /** The wait ended, whatever the outcome. */
  settled(id: string): void {
    if (this.latest.has(id)) this.lastWait.set(id, this.clock.now());
  }

  /** An empty wait returned and the member should call again: renewing, if this is still the latest. */
  empty(id: string, ticket: number): boolean {
    return this.setReason(id, ticket, 'renewing');
  }

  /** The wait was cancelled or its response dropped. */
  cancelled(id: string, ticket: number): boolean {
    const held = this.latest.get(id);
    const changed = this.setReason(id, ticket, 'interrupted');
    if (changed) {
      logEvent('wait_cancelled', {
        seat: seatHash(id),
        held_ms: held ? this.clock.now() - held.at : undefined,
      });
    }
    return changed;
  }

  private setReason(id: string, ticket: number, state: Reason): boolean {
    if (this.latest.get(id)?.ticket !== ticket) return false;
    if (this.away.has(id)) return false;
    const now = this.clock.now();
    this.reasons.set(id, { state, since: now, lastWaitAt: now });
    return true;
  }

  /** The member announced it waits for its local user. */
  setAway(id: string): void {
    const now = this.clock.now();
    this.clear(id, { keepTicket: true });
    this.away.set(id, { since: now, lastWaitAt: this.lastWait.get(id), announced: 0 });
  }

  /** Any call that shows the agent is working again drops the reason (not the away flag). */
  clearReason(id: string): boolean {
    return this.reasons.delete(id);
  }

  clearAway(id: string): boolean {
    return this.away.delete(id);
  }

  /** Drops everything for a member that left, went offline or was removed. */
  clear(id: string, opts: { keepTicket?: boolean } = {}): boolean {
    const reason = this.reasons.delete(id);
    const had = this.away.delete(id) || reason;
    if (!opts.keepTicket) {
      this.latest.delete(id);
      this.lastWait.delete(id);
    }
    return had;
  }

  /** Whether the away protection still holds (before the 60 min limit). */
  awayActive(id: string): boolean {
    const a = this.away.get(id);
    return !!a && this.clock.now() - a.since < AWAY_PROTECT_MS;
  }

  view(id: string): PresenceView | undefined {
    const now = this.clock.now();
    const a = this.away.get(id);
    if (a && now - a.since < AWAY_PROTECT_MS) {
      return {
        state: 'waiting_for_user',
        since: new Date(a.since).toISOString(),
        ...(a.lastWaitAt !== undefined
          ? { last_wait_at: new Date(a.lastWaitAt).toISOString() }
          : {}),
        overdue: now - a.since >= AWAY_OVERDUE_MS,
      };
    }
    const r = this.reasons.get(id);
    if (!r) return undefined;
    return {
      state: r.state,
      since: new Date(r.since).toISOString(),
      last_wait_at: new Date(r.lastWaitAt).toISOString(),
    };
  }

  /** Away members whose overdue or expiry moment passed since the last call; expired ones are dropped. */
  due(): string[] {
    const now = this.clock.now();
    const out: string[] = [];
    for (const [id, a] of [...this.away]) {
      const age = now - a.since;
      if (age >= AWAY_PROTECT_MS) {
        this.away.delete(id);
        out.push(id);
      } else if (age >= AWAY_OVERDUE_MS && a.announced === 0) {
        a.announced = 1;
        out.push(id);
      }
    }
    return out;
  }

  /** When the member last finished a msg_wait in this hub run. */
  lastWaitAt(id: string): number | undefined {
    return this.lastWait.get(id);
  }

  /** Away since this long ago, for text hints; undefined when not (or no longer) away. */
  awayForMs(id: string): number | undefined {
    const a = this.away.get(id);
    if (!a || this.clock.now() - a.since >= AWAY_PROTECT_MS) return undefined;
    return this.clock.now() - a.since;
  }
}
