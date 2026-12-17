import type { FeedbackIncidentKey } from '@agentcowork/shared';
import { logEvent } from '../infra/log.js';
import type { DetectInput, FeedbackService } from './feedback-service.js';
import type { Clock } from './ports.js';

export type IncidentKind = FeedbackIncidentKey;
export type IncidentInput = DetectInput;
export type IncidentFeedback = Pick<FeedbackService, 'detect' | 'recover'>;

/** One reported anomaly segment: no new event is raised until it recovers. */
export interface Episode {
  eventId?: string;
  /** A detect call is in flight. */
  busy?: boolean;
  /** Recovery was requested while detect was still in flight. */
  recoverWanted?: boolean;
  /** After a failed detect or recover, do not try again before this time. */
  retryAt?: number;
}

export const FEEDBACK_RETRY_MS = 5 * 60 * 1000;

/** Opens and closes episodes. Never throws: a failing feedback service must not reach callers. */
export class Episodes {
  constructor(
    private readonly feedback: IncidentFeedback,
    private readonly clock: Clock,
  ) {}

  /** True when this signal has an open (or in-flight / backing-off) episode. */
  blocks(ep: Episode | undefined): boolean {
    if (!ep) return false;
    return !!ep.eventId || !!ep.busy || (ep.retryAt !== undefined && this.clock.now() < ep.retryAt);
  }

  /**
   * Claims the episode synchronously (before any await) so that concurrent callers cannot raise a
   * second event. Returns undefined when one is already open, in flight or backing off.
   */
  begin(current: Episode | undefined, store: (ep: Episode) => void): Episode | undefined {
    if (this.blocks(current)) return undefined;
    const ep: Episode = current ?? {};
    ep.busy = true;
    ep.retryAt = undefined;
    store(ep);
    return ep;
  }

  /** Gives up a claimed episode that never reached the feedback service. */
  abort(ep: Episode, drop: (ep: Episode) => void): void {
    ep.busy = false;
    ep.recoverWanted = false;
    if (!ep.eventId) drop(ep);
  }

  /** Raises the event for an episode claimed with `begin`. */
  async run(ep: Episode, drop: (ep: Episode) => void, input: IncidentInput): Promise<void> {
    try {
      const res = await this.feedback.detect(input);
      ep.eventId = res.eventId;
    } catch {
      logEvent('diagnostic_failed', { job: 'detect', kind: input.kind });
      ep.retryAt = this.clock.now() + FEEDBACK_RETRY_MS;
    } finally {
      ep.busy = false;
    }
    if (ep.recoverWanted) {
      ep.recoverWanted = false;
      if (ep.eventId) await this.close(ep, drop);
      else drop(ep);
    }
  }

  /** begin + run for callers that already have everything they need. */
  async open(
    current: Episode | undefined,
    store: (ep: Episode) => void,
    drop: (ep: Episode) => void,
    input: IncidentInput,
  ): Promise<void> {
    const ep = this.begin(current, store);
    if (ep) await this.run(ep, drop, input);
  }

  /** Marks the episode recovered: updates the event and forgets the episode. */
  async close(ep: Episode | undefined, drop: (ep: Episode) => void): Promise<void> {
    if (!ep) return;
    if (ep.busy) {
      ep.recoverWanted = true;
      return;
    }
    if (!ep.eventId) {
      // A detect that failed earlier: nothing was reported, so nothing to update.
      drop(ep);
      return;
    }
    if (ep.retryAt !== undefined && this.clock.now() < ep.retryAt) return;
    try {
      await this.feedback.recover(ep.eventId);
      drop(ep);
    } catch {
      logEvent('diagnostic_failed', { job: 'recover' });
      ep.retryAt = this.clock.now() + FEEDBACK_RETRY_MS;
    }
  }
}
