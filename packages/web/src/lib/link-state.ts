import { ApiError } from './api';

export type LinkNotice =
  | { kind: 'restarting' }
  | { kind: 'down' }
  | { kind: 'catching' }
  | { kind: 'error'; message: string };

/**
 * What the room page tells the reader about the connection (design 9.3). "Restarting" needs an
 * explicit signal (the SSE `restarting` event or HUB_RESTARTING); a dropped stream, a network
 * failure or a gateway 503 only means unavailable. Other API errors (401, 404...) are real and
 * keep their message.
 */
export function linkNotice(s: {
  restarting: boolean;
  /** The stream dropped (or never connected) and has not been back since. */
  lost: boolean;
  catchUpFailed: boolean;
  error: Error | null;
}): LinkNotice | null {
  const e = s.error;
  if (e instanceof ApiError && e.status >= 400 && e.status < 500)
    return { kind: 'error', message: e.status === 404 ? '房间不存在' : e.message };
  if (s.restarting || (e instanceof ApiError && e.code === 'HUB_RESTARTING'))
    return { kind: 'restarting' };
  if (s.lost) return { kind: 'down' };
  if (e && (!(e instanceof ApiError) || e.status === 503)) return { kind: 'down' };
  if (e) return { kind: 'error', message: e.message };
  if (s.catchUpFailed) return { kind: 'catching' };
  return null;
}

/** Sending waits for the stream: a write during a restart or outage may be lost or duplicated. */
export const sendBlocked = (n: LinkNotice | null, lost: boolean) => lost || n !== null;

export const NOTICE_TEXT: Record<LinkNotice['kind'], string> = {
  restarting: '服务更新中，正在自动重连。页面和草稿已保留，无需刷新。',
  down: '暂时连不上 Hub（网络中断或服务暂不可用），正在自动重连。页面和草稿已保留。',
  catching: '已重新连接，正在同步房间和断线期间的消息…',
  error: '房间状态刷新失败',
};
