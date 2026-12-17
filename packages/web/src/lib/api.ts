import type {
  ClientUsageResult,
  BoardSectionView,
  DeliveryView,
  FeedbackCategory,
  FeedbackSource,
  FeedbackStatus,
  FeedbackView,
  ListResult,
  MemberView,
  MessageView,
  PendingQuestionView,
  RepoProfileSummary,
  RepoProfileView,
  RoomSummaryView,
  SearchHit,
} from '@agentcowork/shared';
import { SseParser } from './sse';

const TOKEN_KEY = 'agentcowork.token';

/** Reads `#token=…` once (then strips it from the URL), falling back to localStorage. */
export function loadToken(): string | null {
  const match = /(?:^|[#&])token=([^&]+)/.exec(window.location.hash);
  if (match) {
    const token = decodeURIComponent(match[1]!);
    try {
      localStorage.setItem(TOKEN_KEY, token);
    } catch {
      // Private mode: keep it for this page load only.
    }
    history.replaceState(
      null,
      '',
      `${window.location.pathname}${stripToken(window.location.hash)}`,
    );
    // replaceState does not fire hashchange; let the router see the cleaned-up route.
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    return token;
  }
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

/** Removes the token parameter from a location hash: "#token=x&/rooms/A" -> "#/rooms/A". */
export function stripToken(hash: string): string {
  const rest = hash
    .replace(/^#/, '')
    .split('&')
    .filter((part) => part && !part.startsWith('token='))
    .join('&');
  return rest ? `#${rest}` : '';
}

export function saveToken(token: string) {
  try {
    localStorage.setItem(TOKEN_KEY, token);
  } catch {
    // ignore
  }
}

export function clearToken() {
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    // ignore
  }
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Extra fields of the error body, e.g. `offline` for MEMBERS_OFFLINE. */
    readonly data: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export interface RoomDetail {
  room: RoomSummaryView;
  stages: string[];
  pause_reason: string | null;
  members: (MemberView & {
    ready: boolean;
    owed_question_seqs: number[];
  })[];
  board: Record<string, BoardSectionView>;
  /** Every delivery record, newest first (design 8.8). */
  deliveries: DeliveryView[];
  pending_questions: PendingQuestionView[];
}

export type HubAuth = 'none' | 'optional' | 'token';

/**
 * How the hub authenticates, asked without a token (design 11.3, 11.4): `none` and `optional`
 * answer anonymous requests, `token` does not. Do not mistake an outage for a login challenge.
 */
export async function hubAuthMode(signal?: AbortSignal): Promise<HubAuth | 'unavailable'> {
  const init = { signal, cache: 'no-store' } as const;
  try {
    const res = await fetch('/api/version', init);
    if (res.status >= 500) return 'unavailable';
    if (res.ok) {
      const body = (await res.json()) as { auth?: HubAuth };
      return body.auth ?? 'none';
    }
    // A hub from before /api/version: anonymous access to the room list means auth is off.
    if (res.status === 404) {
      const rooms = await fetch('/api/rooms', init);
      if (rooms.ok) return 'none';
      if (rooms.status >= 500) return 'unavailable';
    }
  } catch {
    return 'unavailable';
  }
  return 'token';
}

let hubVersion:
  Promise<{ version: string; commit?: string; public_url?: string } | null> | undefined;

/** The hub's release version for the page footer; asked once, null when it cannot be read. */
export function fetchHubVersion() {
  hubVersion ??= (async () => {
    try {
      const token = localStorage.getItem(TOKEN_KEY);
      const res = await fetch('/api/version', {
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
      return res.ok
        ? ((await res.json()) as { version: string; commit?: string; public_url?: string })
        : null;
    } catch {
      return null;
    }
  })();
  return hubVersion;
}

export class Api {
  constructor(
    /** Empty when the hub has authentication turned off; no header is sent then. */
    private readonly token: string,
    /** Called on HTTP 401, e.g. after a host restart issued a new token. */
    private readonly onUnauthorized: () => void = () => undefined,
  ) {}

  private authHeader(): Record<string, string> {
    return this.token ? { authorization: `Bearer ${this.token}` } : {};
  }

  rooms() {
    return this.get<{ rooms: RoomSummaryView[] }>('/api/rooms');
  }

  room(slug: string, signal?: AbortSignal) {
    return this.request<RoomDetail>(`/api/rooms/${encodeURIComponent(slug)}`, {
      method: 'GET',
      cache: 'no-store',
      signal,
    });
  }

  messages(
    slug: string,
    params: { after_seq?: number; before_seq?: number; limit?: number },
    signal?: AbortSignal,
  ) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, String(v));
    return this.request<ListResult>(`/api/rooms/${encodeURIComponent(slug)}/messages?${q}`, {
      method: 'GET',
      cache: 'no-store',
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
        : AbortSignal.timeout(15_000),
    });
  }

  post(
    slug: string,
    body: {
      name: string;
      /** Role the human speaks as, e.g. product. */
      role?: string;
      content: string;
      kind: string;
      mentions?: string[];
      reply_to_seq?: number;
    },
  ) {
    return this.request<{ seq: number; redacted?: string[] }>(
      `/api/rooms/${encodeURIComponent(slug)}/messages`,
      { method: 'POST', body: JSON.stringify(body) },
    );
  }

  createRoom(body: {
    title: string;
    type: 'feature' | 'bug' | 'discussion';
    requirement?: string;
    role: 'product';
  }) {
    return this.request<{ room: RoomSummaryView; participant_id: string }>('/api/rooms', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  /**
   * Fails with MEMBERS_OFFLINE when moving forward past offline members, unless allowAbsent, and
   * with BOARD_INCOMPLETE when moving to the verification stage without a test document, unless
   * allowIncomplete.
   */
  setStage(
    slug: string,
    stage: string,
    name: string,
    opts: { allowAbsent?: boolean; allowIncomplete?: boolean } = {},
  ) {
    return this.request<{ stage: string; previous: string }>(
      `/api/rooms/${encodeURIComponent(slug)}/stage`,
      {
        method: 'POST',
        body: JSON.stringify({
          stage,
          name,
          ...(opts.allowAbsent ? { allow_absent: true } : {}),
          ...(opts.allowIncomplete ? { allow_incomplete: true } : {}),
        }),
      },
    );
  }

  pauseRoom(slug: string, name: string) {
    return this.request<{ status: string }>(`/api/rooms/${encodeURIComponent(slug)}/pause`, {
      method: 'POST',
      body: JSON.stringify({ name }),
    });
  }

  resumeRoom(slug: string, name: string) {
    return this.request<{ status: string }>(`/api/rooms/${encodeURIComponent(slug)}/resume`, {
      method: 'POST',
      body: JSON.stringify({ name }),
    });
  }

  /** Makes `to` (participant_id or handle) the host (design 8.7). */
  setHost(slug: string, to: string, name: string) {
    return this.request<{ host: { participant_id: string; display_name: string } }>(
      `/api/rooms/${encodeURIComponent(slug)}/host`,
      { method: 'POST', body: JSON.stringify({ to, name }) },
    );
  }

  closeRoom(slug: string, name: string) {
    return this.request<{ ok: true }>(`/api/rooms/${encodeURIComponent(slug)}/close`, {
      method: 'POST',
      body: JSON.stringify({ name }),
    });
  }

  /** Reopens a closed room; it comes back paused (design 8.5). */
  reopenRoom(slug: string, name: string) {
    return this.request<{ status: string }>(`/api/rooms/${encodeURIComponent(slug)}/reopen`, {
      method: 'POST',
      body: JSON.stringify({ name }),
    });
  }

  removeMember(slug: string, participantId: string, name: string) {
    return this.request<{ ok: true }>(
      `/api/rooms/${encodeURIComponent(slug)}/members/${encodeURIComponent(participantId)}/remove`,
      { method: 'POST', body: JSON.stringify({ name }) },
    );
  }

  updateBoard(slug: string, key: string, body: { content: string; base_version: number }) {
    return this.request<{ key: string; version: number; redacted?: string[] }>(
      `/api/rooms/${encodeURIComponent(slug)}/board/${encodeURIComponent(key)}`,
      { method: 'PUT', body: JSON.stringify(body) },
    );
  }

  boardHistory(slug: string, key: string) {
    return this.get<{ versions: BoardSectionView[] }>(
      `/api/rooms/${encodeURIComponent(slug)}/board/${encodeURIComponent(key)}/history`,
    );
  }

  /** Which agent tools and models members use, across rooms. */
  clients() {
    return this.get<ClientUsageResult>('/api/clients');
  }

  /** Cross-room search over boards and messages (design 8.9). */
  search(q: string, limit = 30) {
    const params = new URLSearchParams({ q, limit: String(limit) });
    return this.get<{ hits: SearchHit[] }>(`/api/search?${params}`);
  }

  repos() {
    return this.get<{ repos: RepoProfileSummary[] }>('/api/repos');
  }

  repo(name: string) {
    return this.get<RepoProfileView>(`/api/repos/${encodeURIComponent(name)}`);
  }

  /** `base_version` 0 creates the profile; a stale one fails with VERSION_CONFLICT (409). */
  saveRepo(name: string, body: { name?: string; content: string; base_version: number }) {
    return this.request<RepoProfileView>(`/api/repos/${encodeURIComponent(name)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    });
  }

  feedback(
    query: {
      status?: FeedbackStatus | 'all';
      category?: FeedbackCategory;
      source?: FeedbackSource;
    } = {},
  ) {
    const q = new URLSearchParams();
    if (query.source) q.set('source', query.source);
    if (query.status) q.set('status', query.status);
    if (query.category) q.set('category', query.category);
    return this.get<{ feedback: FeedbackView[]; open_count: number }>(`/api/feedback?${q}`);
  }

  submitFeedback(body: {
    category: FeedbackCategory;
    title: string;
    detail: string;
    room?: string;
    name?: string;
  }) {
    return this.request<{ id: string }>('/api/feedback', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  updateFeedback(id: string, body: { status: FeedbackStatus; note?: string; fixed_in?: string }) {
    return this.request<FeedbackView>(`/api/feedback/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  }

  /** Subscribes to room events; reconnects with backoff until the signal aborts. */
  async subscribe(
    slug: string,
    handlers: {
      onMessage: (m: MessageView) => void;
      onMembers: () => void;
      onOpen: () => void;
      /** The stream errored or ended (before the next retry). */
      onClose?: () => void;
      /** The hub is restarting for an update; the stream ends and reconnects. */
      onRestarting?: () => void;
    },
    signal: AbortSignal,
  ) {
    let delay = 1000;
    while (!signal.aborted) {
      // A half-open gateway connection need not produce EOF. Expect a heartbeat every 15s.
      const stream = new AbortController();
      const watchdog = () => setTimeout(() => stream.abort(), 45_000);
      let deadline = watchdog();
      try {
        const res = await fetch(`/api/rooms/${encodeURIComponent(slug)}/events`, {
          headers: this.authHeader(),
          signal: AbortSignal.any([signal, stream.signal]),
        });
        if (res.status === 401) return this.onUnauthorized();
        if (!res.ok || !res.body) throw new Error(`events: HTTP ${res.status}`);
        const parser = new SseParser();
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        for (;;) {
          const { value, done } = await reader.read();
          if (done || signal.aborted) break;
          clearTimeout(deadline);
          deadline = watchdog();
          for (const ev of parser.push(value)) {
            if (ev.event === 'ready') {
              delay = 1000;
              handlers.onOpen();
            } else if (ev.event === 'message')
              handlers.onMessage(JSON.parse(ev.data) as MessageView);
            else if (ev.event === 'members') handlers.onMembers();
            else if (ev.event === 'restarting') handlers.onRestarting?.();
          }
        }
      } catch {
        if (signal.aborted) return;
      } finally {
        clearTimeout(deadline);
        stream.abort();
      }
      if (signal.aborted) return;
      handlers.onClose?.();
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, delay);
        signal.addEventListener('abort', done, { once: true });
      });
      delay = Math.min(delay * 2, 15_000);
    }
  }

  private get<T>(path: string) {
    return this.request<T>(path, { method: 'GET' });
  }

  private async request<T>(path: string, init: RequestInit): Promise<T> {
    const res = await fetch(path, {
      ...init,
      headers: {
        ...this.authHeader(),
        ...(init.body ? { 'content-type': 'application/json' } : {}),
      },
    });
    if (res.status === 401) this.onUnauthorized();
    const body = (await res.json().catch(() => ({}))) as {
      error?: string;
      message?: string;
    } & Record<string, unknown>;
    if (!res.ok) {
      const { error, message, ...data } = body;
      throw new ApiError(res.status, error ?? 'HTTP', message ?? res.statusText, data);
    }
    return body as T;
  }
}
