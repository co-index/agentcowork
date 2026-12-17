import type { MessageView } from '@agentcowork/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Api, ApiError } from '../src/lib/api';
import { createCatchUp, lastSeq } from '../src/lib/catchup';
import { linkNotice, sendBlocked } from '../src/lib/link-state';

const msg = (seq: number) => ({ seq }) as unknown as MessageView;
const idle = { restarting: false, lost: false, catchUpFailed: false, error: null };

describe('linkNotice', () => {
  it('needs an explicit signal to say restarting', () => {
    expect(linkNotice({ ...idle, restarting: true })?.kind).toBe('restarting');
    const e = new ApiError(503, 'HUB_RESTARTING', 'restarting');
    expect(linkNotice({ ...idle, error: e })?.kind).toBe('restarting');
    expect(linkNotice({ ...idle, lost: true })?.kind).toBe('down');
    expect(linkNotice({ ...idle, error: new ApiError(503, 'HTTP', 'Bad Gateway') })?.kind).toBe(
      'down',
    );
    expect(linkNotice({ ...idle, error: new TypeError('Failed to fetch') })?.kind).toBe('down');
  });

  it('keeps real errors and reports a failed catch-up', () => {
    const n = linkNotice({ ...idle, lost: true, error: new ApiError(404, 'NOT_FOUND', 'gone') });
    expect(n).toEqual({ kind: 'error', message: '房间不存在' });
    expect(linkNotice({ ...idle, catchUpFailed: true })?.kind).toBe('catching');
    expect(linkNotice(idle)).toBeNull();
  });

  it('holds sending through disconnection and incomplete synchronization', () => {
    expect(sendBlocked(null, false)).toBe(false);
    expect(sendBlocked({ kind: 'down' }, true)).toBe(true);
    expect(sendBlocked({ kind: 'restarting' }, false)).toBe(true);
    expect(sendBlocked({ kind: 'catching' }, false)).toBe(true);
    expect(sendBlocked({ kind: 'down' }, false)).toBe(true);
  });
});

describe('createCatchUp', () => {
  let ac: AbortController;
  beforeEach(() => {
    vi.useFakeTimers();
    ac = new AbortController();
  });
  afterEach(() => {
    ac.abort();
    vi.useRealTimers();
  });
  const make = (
    fetchPage: (after: number) => Promise<{ messages: MessageView[]; has_more: boolean }>,
  ) => {
    const got: number[] = [];
    const failed = vi.fn();
    const c = createCatchUp({
      fetchPage,
      ready: Promise.resolve(),
      onMessages: (m) => got.push(...m.map((x) => x.seq)),
      onFailed: failed,
      signal: ac.signal,
      retryDelay: () => 1000,
    });
    return { c, got, failed };
  };

  it('does not skip the gap when a pushed message arrives after a failed catch-up', async () => {
    const all = [msg(11), msg(12), msg(13)];
    let down = true;
    const calls: number[] = [];
    const { c, got, failed } = make(async (after) => {
      calls.push(after);
      if (down) throw new Error('503');
      return { messages: all.filter((m) => m.seq > after), has_more: false };
    });
    c.loaded(10);
    await c.run();
    expect(failed).toHaveBeenLastCalledWith(true);
    c.live(99); // new stream event before the gap is filled
    expect(c.cursor()).toBe(10);
    down = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toEqual([10, 10]);
    expect(got).toEqual([11, 12, 13]);
    expect(failed).toHaveBeenLastCalledWith(false);
    c.live(14);
    expect(c.cursor()).toBe(14);
  });

  it('keeps progress of pages fetched before a failure', async () => {
    let n = 0;
    const { c, got } = make(async (after) => {
      if (++n === 2) throw new Error('boom');
      return { messages: [msg(after + 1)], has_more: true };
    });
    await c.run();
    expect(got).toEqual([1]);
    expect(c.cursor()).toBe(1);
  });

  it('drops a superseded run and cancels retries on disconnect or abort', async () => {
    const fetchPage = vi.fn().mockRejectedValue(new Error('x'));
    const { c, failed } = make(fetchPage);
    await c.run();
    expect(fetchPage).toHaveBeenCalledTimes(1);
    c.disconnected();
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(failed).toHaveBeenLastCalledWith(false);

    await c.run();
    ac.abort();
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchPage).toHaveBeenCalledTimes(2);

    // A slow first run finishing after a newer one must not deliver or flag anything.
    const ac2 = new AbortController();
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    const delivered: number[] = [];
    const c2 = createCatchUp({
      fetchPage: vi
        .fn()
        .mockImplementationOnce(async () => {
          await slow;
          return { messages: [msg(5)], has_more: false };
        })
        .mockResolvedValue({ messages: [], has_more: false }),
      ready: Promise.resolve(),
      onMessages: (m) => delivered.push(lastSeq(m)),
      onFailed: () => {},
      signal: ac2.signal,
    });
    const first = c2.run();
    await Promise.resolve();
    await c2.run();
    release();
    await first;
    expect(delivered).toEqual([]);
  });
});

describe('room stream reconnect', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('retries after a half-open stream and a gateway 503 without replaying writes', async () => {
    vi.useFakeTimers();
    const ac = new AbortController();
    const stalled = (_url: string, init: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init.signal!.addEventListener('abort', () => reject(new Error('stalled')));
      });
    const fetcher = vi
      .fn(stalled)
      .mockImplementationOnce(stalled)
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', fetcher);
    const onClose = vi.fn();
    const onRestarting = vi.fn();
    const running = new Api('').subscribe(
      'ROOM',
      { onClose, onRestarting, onOpen: vi.fn(), onMembers: vi.fn(), onMessage: vi.fn() },
      ac.signal,
    );
    await vi.advanceTimersByTimeAsync(44_999);
    expect(onClose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_001);
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(onRestarting).not.toHaveBeenCalled();
    expect(fetcher.mock.calls.map(([url, init]) => [url, init.method ?? 'GET'])).toEqual(
      Array(2).fill(['/api/rooms/ROOM/events', 'GET']),
    );
    ac.abort();
    await running;
    expect(vi.getTimerCount()).toBe(0);
  });
});
