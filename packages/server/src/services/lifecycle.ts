/** Seconds an agent is told to wait before retrying while the hub restarts (design 9.3). */
export const RESTART_RETRY_SECONDS = 10;

/** What the hub tells an agent whose call hits a restarting hub (error message and wait hint). */
export const RESTART_ADVICE =
  'The hub is restarting for an update; your room and participant_id are kept. Retry reads in a ' +
  `few seconds (about ${RESTART_RETRY_SECONDS}); on connection errors keep retrying every few ` +
  'seconds for up to 10 minutes before giving up. Do not leave the room. Check a write whose ' +
  'result is unknown before replaying it. If the same participant_id recovers automatically ' +
  'within 120 seconds of the first restart signal with only brief 503s or disconnects, do not report ' +
  'or queue this update. Over 120 seconds, identity/data issues or manual fixes: report once.';

export type CallKind = 'call' | 'wait';

/**
 * Tracks whether the hub is draining for a restart and which MCP calls are in flight, so a
 * deploy can wait for writes to finish without being held up by msg_wait (design 9.3).
 */
export class Lifecycle {
  private isDraining = false;
  private startedAt: number | undefined;
  private calls = 0;
  private waitCalls = 0;
  private readonly drainListeners = new Set<() => void>();
  private readonly idleListeners = new Set<() => void>();

  get draining(): boolean {
    return this.isDraining;
  }

  get drainStartedAt(): number | undefined {
    return this.startedAt;
  }

  /** In-flight MCP requests other than msg_wait. */
  get inFlightCalls(): number {
    return this.calls;
  }

  /** Marks a request as running; call the returned function when it has been answered. */
  begin(kind: CallKind): () => void {
    if (kind === 'wait') this.waitCalls++;
    else this.calls++;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      if (kind === 'wait') this.waitCalls--;
      else this.calls--;
      if (this.calls === 0 && this.waitCalls === 0) for (const fn of [...this.idleListeners]) fn();
    };
  }

  /** Runs `fn` when draining starts (immediately if it already has). Returns an unsubscribe. */
  onDrain(fn: () => void): () => void {
    if (this.isDraining) {
      fn();
      return () => undefined;
    }
    this.drainListeners.add(fn);
    return () => this.drainListeners.delete(fn);
  }

  /** Enters the draining state; false if it already was. */
  start(now = Date.now()): boolean {
    if (this.isDraining) return false;
    this.isDraining = true;
    this.startedAt = now;
    for (const fn of [...this.drainListeners]) {
      try {
        fn();
      } catch {
        // One broken stream must not keep the others from being told.
      }
    }
    this.drainListeners.clear();
    return true;
  }

  /** Resolves true once no request is in flight, or false after `timeoutMs`. */
  idle(timeoutMs: number): Promise<boolean> {
    if (this.calls === 0 && this.waitCalls === 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(timer);
        this.idleListeners.delete(onIdle);
        resolve(ok);
      };
      const onIdle = () => done(true);
      const timer = setTimeout(() => done(false), Math.max(0, timeoutMs));
      this.idleListeners.add(onIdle);
    });
  }
}
