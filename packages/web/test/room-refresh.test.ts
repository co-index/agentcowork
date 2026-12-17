import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RoomDetail } from '../src/lib/api';
import { watchRoomDetail } from '../src/lib/room-refresh';

const snapshot = { members: [] } as unknown as RoomDetail;
let ac: AbortController;
let tab: EventTarget & { hidden: boolean };
beforeEach(() => {
  vi.useFakeTimers();
  ac = new AbortController();
  tab = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal('document', tab);
  vi.stubGlobal('window', new EventTarget());
});
afterEach(() => {
  ac.abort();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('room presence refresh', () => {
  it('serializes snapshots and coalesces events arriving during a slow read', async () => {
    let resolve!: (detail: RoomDetail) => void;
    const slow = new Promise<RoomDetail>((done) => {
      resolve = done;
    });
    const current = { ...snapshot };
    const load = vi.fn().mockReturnValueOnce(slow).mockResolvedValue(current);
    const show = vi.fn();
    const refresh = watchRoomDetail(load, show, () => {}, ac.signal);
    void refresh();
    void refresh();
    expect(load).toHaveBeenCalledTimes(1);
    resolve(snapshot);
    await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledTimes(2);
    expect(show.mock.lastCall?.[0]).toBe(current);
  });

  it('reconciles after silence, skips hidden polling, and refreshes on return and reconnect', async () => {
    const load = vi.fn().mockResolvedValue(snapshot);
    watchRoomDetail(
      load,
      () => {},
      () => {},
      ac.signal,
    );
    await vi.advanceTimersByTimeAsync(30_000);
    expect(load).toHaveBeenCalledTimes(2);
    tab.hidden = true;
    tab.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).toHaveBeenCalledTimes(2);
    tab.hidden = false;
    tab.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledTimes(3);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    window.dispatchEvent(new Event('focus'));
    expect(load).toHaveBeenCalledTimes(5);
    ac.abort();
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).toHaveBeenCalledTimes(5);
  });

  it('retries a transient error without needing a new event', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(snapshot);
    const show = vi.fn();
    const fail = vi.fn();
    watchRoomDetail(load, show, fail, ac.signal);
    await vi.advanceTimersByTimeAsync(5000);
    expect(fail).toHaveBeenCalledOnce();
    expect(show).toHaveBeenCalledWith(snapshot);
  });

  it('does not apply late results or queue another read after unmount', async () => {
    const load = vi.fn().mockResolvedValue(snapshot);
    const show = vi.fn();
    const refresh = watchRoomDetail(load, show, () => {}, ac.signal);
    void refresh();
    ac.abort();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).toHaveBeenCalledOnce();
    expect(show).not.toHaveBeenCalled();
  });
});
