import type { RoomDetail } from './api';

/** SSE drives updates. A visible tab also reconciles after silence or a network change. */
export function watchRoomDetail(
  load: (signal: AbortSignal) => Promise<RoomDetail>,
  onDetail: (detail: RoomDetail) => void,
  onError: (error: Error) => void,
  signal: AbortSignal,
) {
  let running = false;
  let pending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  // A burst during a read requires one follow-up, not concurrent reads that can finish out of order.
  async function refresh() {
    if (signal.aborted) return;
    if (running) {
      pending = true;
      return;
    }
    clearTimeout(timer);
    running = true;
    let delay = 30_000;
    try {
      const detail = await load(AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
      if (!signal.aborted) onDetail(detail);
    } catch (error) {
      if (!signal.aborted && !pending) onError(error as Error);
      delay = 5_000;
    } finally {
      running = false;
      if (!signal.aborted) {
        if (pending) {
          pending = false;
          void refresh();
        } else if (!document.hidden) {
          timer = setTimeout(refreshVisible, delay);
        }
      }
    }
  }

  function refreshVisible() {
    if (!document.hidden) void refresh();
  }
  document.addEventListener('visibilitychange', refreshVisible, { signal });
  window.addEventListener('online', refreshVisible, { signal });
  window.addEventListener('focus', refreshVisible, { signal });
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  void refresh();
  return refresh;
}
