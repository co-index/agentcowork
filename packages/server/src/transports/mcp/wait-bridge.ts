import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import type { EventId, StreamId } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { logEvent } from '../../infra/log.js';
import { sha256 } from '../../services/ids.js';
import { BoundedEventStore } from './event-store.js';

/** How long a cut POST response may take to come back with Last-Event-ID before its wait is dropped. */
export const DEFAULT_WAIT_GRACE_MS = 5000;

/** Why a wait was stopped by the transport; delivered as `signal.reason` to the service. */
export type WaitInterruptReason = 'response_disconnected' | 'mcp_cancelled' | 'session_closed';

type RequestId = string | number;
/** The SDK's standing GET stream id; events on it never belong to one request. */
const STANDALONE_STREAM = '_GET_stream';

/** The JSON-RPC ids of the msg_wait calls in a POST body (a single message or a batch). */
export function waitCallIds(body: unknown): RequestId[] {
  const messages = Array.isArray(body) ? body : [body];
  const ids: RequestId[] = [];
  for (const m of messages) {
    const c = m as { id?: unknown; method?: unknown; params?: { name?: unknown } } | null;
    if (
      c?.method === 'tools/call' &&
      c.params?.name === 'msg_wait' &&
      (typeof c.id === 'string' || typeof c.id === 'number')
    ) {
      ids.push(c.id);
    }
  }
  return ids;
}

/** HTTP response (POST, or a GET resuming it) that carries the results of one or more waits. */
export interface Carrier {
  waits: Set<Wait>;
  /** SDK stream id of the POST, learned from its first stored event. */
  streamId?: StreamId;
  /** Responses currently attached (the POST, and a resuming GET possibly overlapping it). */
  live: number;
}

interface Wait {
  id: RequestId;
  /** Random id for log correlation; unrelated to any client-visible id. */
  wait: string;
  carrier: Carrier;
  controller: AbortController;
  startedAt: number;
  lostAt?: number;
  timer?: NodeJS.Timeout;
  /** Hashed seat, only when the caller really owns the participant. */
  seat?: string;
  detach?: () => void;
}

/** Event store that tells the bridge which stream a POST's events landed on. */
class ObservedEventStore extends BoundedEventStore {
  constructor(private readonly onStore: (streamId: StreamId, message: JSONRPCMessage) => void) {
    super();
  }

  override async storeEvent(streamId: StreamId, message: JSONRPCMessage): Promise<EventId> {
    const id = await super.storeEvent(streamId, message);
    this.onStore(streamId, message);
    return id;
  }
}

/**
 * Per-session link between HTTP responses and the msg_wait calls they carry (design 9.1.1).
 *
 * The SDK signals tool handlers only on an explicit MCP cancel or transport close; a POST whose
 * response is cut mid-wait would otherwise hold its wait until the timeout. The bridge watches the
 * response of each msg_wait POST: when it closes unfinished, the wait gets a short grace for the
 * client to resume it (GET + Last-Event-ID, matched to the exact stream, not the session) and is
 * aborted if nobody does. A wait is only ever tied to its own request, so other calls of the same
 * session are untouched. Nothing here logs session ids, arguments, message bodies or credentials.
 */
export class WaitBridge {
  readonly eventStore: BoundedEventStore;
  private readonly waits = new Map<RequestId, Wait>();
  private readonly streams = new Map<StreamId, Carrier>();
  private readonly context = new AsyncLocalStorage<Carrier>();

  constructor(
    private readonly connection: string,
    private readonly graceMs: number = DEFAULT_WAIT_GRACE_MS,
  ) {
    this.eventStore = new ObservedEventStore((streamId, message) => this.stored(streamId, message));
  }

  get pending(): number {
    return this.waits.size;
  }

  /** Registers the msg_wait calls of a POST before the SDK sees it; undefined if it has none. */
  open(ids: RequestId[]): Carrier | undefined {
    if (ids.length === 0) return undefined;
    const carrier: Carrier = { waits: new Set(), live: 0 };
    for (const id of ids) {
      // A client reusing an id of a call still in flight replaces it; the older one is stopped.
      const previous = this.waits.get(id);
      if (previous) this.stop(previous, 'mcp_cancelled', false);
      const wait: Wait = {
        id,
        wait: randomUUID(),
        carrier,
        controller: new AbortController(),
        startedAt: Date.now(),
      };
      carrier.waits.add(wait);
      this.waits.set(id, wait);
    }
    return carrier;
  }

  /** Runs the SDK's handling of the POST so that the events it stores are tied to `carrier`. */
  run<T>(carrier: Carrier | undefined, fn: () => T): T {
    return carrier ? this.context.run(carrier, fn) : fn();
  }

  /** Watches a response; one that closes before it finished starts the grace of its waits. */
  watch(carrier: Carrier, res: ServerResponse): void {
    carrier.live++;
    res.once('close', () => {
      carrier.live--;
      // A response that ended normally carried its result; anything else was cut or refused.
      if (res.writableFinished && res.statusCode === 200) return;
      if (carrier.live === 0) this.lost(carrier);
    });
  }

  /**
   * Finds the carrier a Last-Event-ID belongs to, by the stream of that very event. Called before
   * the SDK replays, so the grace stops as soon as the client is back.
   */
  async resume(lastEventId: string): Promise<Carrier | undefined> {
    const streamId = await this.eventStore.getStreamIdForEventId(lastEventId);
    const carrier = streamId === undefined ? undefined : this.streams.get(streamId);
    if (!carrier || carrier.waits.size === 0) return undefined;
    for (const w of carrier.waits) {
      if (w.timer === undefined) continue;
      clearTimeout(w.timer);
      w.timer = undefined;
      logEvent('mcp_wait_resumed', {
        connection: this.connection,
        wait: w.wait,
        ...(w.seat && { seat: w.seat }),
        lost_ms: Date.now() - (w.lostAt ?? Date.now()),
      });
      w.lostAt = undefined;
    }
    return carrier;
  }

  /**
   * The signal for the tool handler of request `id`: it fires on an explicit MCP cancel (at once)
   * or when the response was cut and not resumed in time. Undefined for a request the bridge does
   * not know, which the caller then serves with the SDK signal alone.
   */
  signalFor(id: RequestId, mcpSignal: AbortSignal): AbortSignal | undefined {
    const wait = this.waits.get(id);
    if (!wait) return undefined;
    const onCancel = () => {
      if (this.waits.get(id) === wait) this.stop(wait, 'mcp_cancelled');
    };
    if (mcpSignal.aborted) onCancel();
    else {
      mcpSignal.addEventListener('abort', onCancel, { once: true });
      wait.detach = () => mcpSignal.removeEventListener('abort', onCancel);
    }
    return AbortSignal.any([mcpSignal, wait.controller.signal]);
  }

  /** Records which seat the wait belongs to (only logged hashed, never the participant id). */
  setSeat(id: RequestId, memberId: string): void {
    const wait = this.waits.get(id);
    if (wait) wait.seat = sha256(memberId).slice(0, 16);
  }

  /** True if the transport stopped this wait: its result must not count as delivered. */
  interrupted(id: RequestId): boolean {
    return this.waits.get(id)?.controller.signal.aborted ?? false;
  }

  /** The wait finished (result, error or cancel): release its timers and bookkeeping. */
  release(id: RequestId): void {
    const wait = this.waits.get(id);
    if (wait) this.forget(wait);
  }

  /** The POST failed before any tool ran: forget its waits without interrupting anything. */
  drop(carrier: Carrier): void {
    for (const wait of [...carrier.waits]) this.forget(wait);
  }

  /** Session closed: stop every wait and drop all state. */
  closeAll(): void {
    for (const wait of [...this.waits.values()]) this.stop(wait, 'session_closed');
    this.waits.clear();
    this.streams.clear();
  }

  private stored(streamId: StreamId, message: JSONRPCMessage): void {
    if (streamId === STANDALONE_STREAM) return;
    const carrier = this.context.getStore();
    if (carrier && carrier.streamId === undefined && carrier.waits.size > 0) {
      carrier.streamId = streamId;
      this.streams.set(streamId, carrier);
    }
    // The final response of a request ends its wait, whether or not the tool handler ran.
    const m = message as { id?: unknown; result?: unknown; error?: unknown };
    if ((m.result !== undefined || m.error !== undefined) && m.id !== undefined) {
      this.release(m.id as RequestId);
    }
  }

  private lost(carrier: Carrier): void {
    for (const w of carrier.waits) {
      if (w.timer !== undefined || w.controller.signal.aborted) continue;
      w.lostAt = Date.now();
      logEvent('mcp_wait_stream_lost', {
        connection: this.connection,
        wait: w.wait,
        ...(w.seat && { seat: w.seat }),
        waited_ms: w.lostAt - w.startedAt,
        grace_ms: this.graceMs,
      });
      w.timer = setTimeout(() => this.stop(w, 'response_disconnected'), this.graceMs);
      w.timer.unref();
    }
  }

  private stop(wait: Wait, reason: WaitInterruptReason, log = true): void {
    if (wait.timer !== undefined) clearTimeout(wait.timer);
    wait.timer = undefined;
    if (wait.controller.signal.aborted) return;
    if (log) {
      logEvent('mcp_wait_interrupted', {
        connection: this.connection,
        wait: wait.wait,
        ...(wait.seat && { seat: wait.seat }),
        reason,
        waited_ms: Date.now() - wait.startedAt,
      });
    }
    wait.controller.abort(reason);
  }

  private forget(wait: Wait): void {
    if (wait.timer !== undefined) clearTimeout(wait.timer);
    wait.timer = undefined;
    wait.detach?.();
    wait.detach = undefined;
    if (this.waits.get(wait.id) === wait) this.waits.delete(wait.id);
    const { carrier } = wait;
    carrier.waits.delete(wait);
    if (carrier.waits.size === 0 && carrier.streamId !== undefined) {
      this.streams.delete(carrier.streamId);
    }
  }
}
