import type { MessageView } from '@agentcowork/shared';
import { mergeMessages } from './format';

type Page = { messages: MessageView[]; has_more: boolean };

/** The highest seq held, or 0 when there are no messages. */
export function lastSeq(messages: MessageView[]): number {
  return messages.reduce((max, m) => Math.max(max, m.seq), 0);
}

/** Adds one pushed message; returns the same array when its seq is already present. */
export function addMessage(current: MessageView[], m: MessageView): MessageView[] {
  return current.some((x) => x.seq === m.seq) ? current : mergeMessages(current, [m]);
}

/**
 * Keeps a cursor of the newest seq known to be contiguous with everything before it, and fills
 * the gap after a (re)connect. The cursor only moves past a page that was fetched successfully
 * (or, while connected and caught up, past a pushed message), so a failed catch-up followed by a
 * new stream event cannot skip the messages in between. Each run supersedes the previous one;
 * failures retry with backoff until a disconnect, a newer run or the signal ends them.
 */
export function createCatchUp(o: {
  fetchPage: (afterSeq: number, signal: AbortSignal) => Promise<Page>;
  /** Resolves when the initial page load settled (success or not). */
  ready: Promise<unknown>;
  onMessages: (messages: MessageView[]) => void;
  /** True while the last catch-up failed and a retry is scheduled. */
  onFailed: (failed: boolean) => void;
  signal: AbortSignal;
  retryDelay?: (attempt: number) => number;
}) {
  const delayOf = o.retryDelay ?? ((n: number) => Math.min(2000 * 2 ** n, 15_000));
  let synced = 0;
  let caughtUp = false;
  let run = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  function cancel() {
    clearTimeout(timer);
    run.abort();
    caughtUp = false;
  }
  o.signal.addEventListener('abort', cancel, { once: true });

  async function attempt(signal: AbortSignal, n: number): Promise<void> {
    const stale = () => signal.aborted || o.signal.aborted;
    try {
      await o.ready;
      if (stale()) return;
      for (;;) {
        const page = await o.fetchPage(synced, signal);
        if (stale()) return;
        if (page.messages.length === 0) break;
        const next = lastSeq(page.messages);
        if (next <= synced) throw new Error('Message cursor did not advance');
        o.onMessages(page.messages);
        synced = next;
        if (!page.has_more) break;
      }
      caughtUp = true;
      o.onFailed(false);
    } catch {
      if (stale()) return;
      o.onFailed(true);
      timer = setTimeout(() => void attempt(signal, n + 1), delayOf(n));
    }
  }

  return {
    /** The initial page load reached this seq. */
    loaded(seq: number) {
      synced = Math.max(synced, seq);
    },
    /** A pushed message; advances the cursor only when nothing is missing before it. */
    live(seq: number) {
      if (caughtUp) synced = Math.max(synced, seq);
    },
    /** (Re)connected: fill the gap from the cursor. */
    run() {
      cancel();
      run = new AbortController();
      return attempt(run.signal, 0);
    },
    /** Connection lost: cancel any run or retry; the next run starts from the cursor. */
    disconnected() {
      cancel();
      o.onFailed(false);
    },
    cursor: () => synced,
  };
}
