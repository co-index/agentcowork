import { randomUUID } from 'node:crypto';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Services } from '../../app.js';
import type { Principal } from '../../domain/models.js';
import { RESTART_ADVICE, RESTART_RETRY_SECONDS } from '../../services/lifecycle.js';
import type { AuthProvider } from '../../services/ports.js';
import { logEvent } from '../../infra/log.js';
import { sha256 } from '../../services/ids.js';
import { createMcpServer } from './tools.js';
import { DEFAULT_WAIT_GRACE_MS, WaitBridge, waitCallIds, type Carrier } from './wait-bridge.js';

const SESSION_IDLE_MS = 30 * 60 * 1000;

/** A call taking longer than the longest msg_wait plus slack is logged (diagnosing hung calls). */
const SLOW_CALL_MS = 270_000;

/** Do not echo unvalidated JSON-RPC input into logs. */
function describeCall(body: unknown): string {
  const method = (body as { method?: unknown } | undefined)?.method;
  return method === 'tools/call' || method === 'initialize' ? method : 'other';
}

/** True for a tools/call of msg_wait, which must not hold up a drain (design 9.3). */
function isWaitCall(body: unknown): boolean {
  const b = body as { method?: string; params?: { name?: string } } | undefined;
  return b?.method === 'tools/call' && b.params?.name === 'msg_wait';
}

/** Session ids this hub would have issued (UUIDs) or a client could plausibly echo back. */
const RESUMABLE_SESSION_ID = /^[A-Za-z0-9_-]{8,128}$/;

/** For a DELETE of a session the hub no longer has: there is nothing left to close. */
const SESSION_GONE = 'Session not found: it expired or the hub restarted.';

/**
 * Marks a fresh transport as already initialized under `id`, so a client whose session the hub
 * forgot (restart, idle reclaim) carries on with its old mcp-session-id (design 9.1). The SDK has
 * no public hook for this; the shape is pinned by the session-resume tests.
 */
function adoptSessionId(transport: StreamableHTTPServerTransport, id: string): void {
  const inner = (
    transport as unknown as {
      _webStandardTransport?: { sessionId?: string; _initialized?: boolean };
    }
  )._webStandardTransport;
  if (!inner || inner._initialized !== false) {
    throw new Error('MCP SDK transport internals changed: cannot resume a session');
  }
  inner.sessionId = id;
  inner._initialized = true;
}

/** Why a session went away, for the structured close log. */
type CloseReason = 'client_close' | 'idle' | 'evicted' | 'shutdown';

/** Grace for a cut msg_wait response to resume (design 9.1.1); the env var is for tests and tuning. */
function graceFromEnv(): number {
  const n = Number(process.env.AGENTCOWORK_WAIT_GRACE_MS);
  return Number.isSafeInteger(n) &&
    n >= 0 &&
    n <= 60000 &&
    process.env.AGENTCOWORK_WAIT_GRACE_MS?.trim()
    ? n
    : DEFAULT_WAIT_GRACE_MS;
}

interface Session {
  connection: string;
  /** Ties each msg_wait to its own HTTP response (cut stream, Last-Event-ID resume, cancel). */
  waits: WaitBridge;
  transport: StreamableHTTPServerTransport;
  principal: Principal;
  participants: Set<string>;
  openedAt: number;
  lastActiveAt: number;
  /** Requests currently being served, including the client's standing GET stream. */
  inFlight: number;
  /** POST requests (tool calls) in progress; only these protect a session from eviction. */
  calls: number;
}

/**
 * MCP Streamable HTTP endpoint at /mcp (stateful sessions, one McpServer per session).
 * Only Streamable HTTP is supported; the deprecated HTTP+SSE transport is not.
 */
export function registerMcpEndpoint(
  app: FastifyInstance,
  services: Services,
  auth: AuthProvider,
  maxSessions = Infinity,
  opts: { publicUrl?: string; waitGraceMs?: number } = {},
) {
  const waitGraceMs = opts.waitGraceMs ?? graceFromEnv();
  const sessions = new Map<string, Session>();
  services.metrics.addCollector(() => [
    {
      name: 'agentcowork_mcp_sessions_open',
      help: 'MCP sessions currently held by the hub.',
      value: sessions.size,
    },
  ]);
  /** Sessions being resumed, so concurrent requests with the same forgotten id share one. */
  const resuming = new Map<string, Promise<Session | undefined>>();

  const authenticate = async (req: FastifyRequest, reply: FastifyReply) => {
    const header = req.headers.authorization ?? '';
    const match = /^Bearer\s+(\S+)$/i.exec(header);
    const principal = await auth.authenticate(match?.[1]);
    if (!principal) {
      await reply
        .code(401)
        .header('WWW-Authenticate', 'Bearer realm="agentcowork"')
        .send(jsonRpcError(-32001, 'Missing or invalid bearer token'));
      return undefined;
    }
    // Empty when auth is off and the client sent no token; tools only read the principal.
    return { principal, token: match?.[1] ?? '' };
  };

  const serve = async (
    session: Session,
    req: FastifyRequest,
    reply: FastifyReply,
    token: string,
  ) => {
    const authInfo: AuthInfo = {
      token,
      clientId: session.principal.userId,
      scopes: [],
      extra: {
        principal: session.principal,
        // Where to send an anonymous caller to get a token (auth_notice, design 11.4).
        hubUrl: opts.publicUrl?.replace(/\/+$/, '') ?? `http://${req.headers.host ?? 'localhost'}`,
      },
    };
    session.lastActiveAt = Date.now();
    const isCall = req.method === 'POST';
    session.inFlight++;
    if (isCall) session.calls++;
    const started = Date.now();
    // Only POSTs count: the standing GET stream lasts as long as the session.
    const endCall = isCall
      ? services.lifecycle.begin(isWaitCall(req.body) ? 'wait' : 'call')
      : undefined;
    // msg_wait POSTs and the GET that resumes one are watched for a cut response (design 9.1.1).
    const lastEventId = req.method === 'GET' ? req.headers['last-event-id'] : undefined;
    const carrier: Carrier | undefined = isCall
      ? session.waits.open(waitCallIds(req.body))
      : typeof lastEventId === 'string'
        ? await session.waits.resume(lastEventId)
        : undefined;
    if (carrier) session.waits.watch(carrier, reply.raw);
    reply.hijack();
    try {
      await session.waits.run(carrier, () =>
        session.transport.handleRequest(
          Object.assign(req.raw, { auth: authInfo }),
          reply.raw,
          req.body,
        ),
      );
    } finally {
      // An error response (bad request, closed session) means no tool ran for these waits.
      if (carrier && isCall && reply.raw.statusCode !== 200) session.waits.drop(carrier);
      endCall?.();
      session.inFlight--;
      if (isCall) session.calls--;
      session.lastActiveAt = Date.now();
      const ms = session.lastActiveAt - started;
      if (isCall && ms > SLOW_CALL_MS) {
        services.metrics.slowCalls.inc();
        logEvent('slow_mcp_call', {
          ms,
          call: describeCall(req.body),
          connection: session.connection,
          // false: the client was gone before the response was written (a cut connection).
          delivered: reply.raw.writableFinished,
        });
      }
    }
  };

  /**
   * Drops a session. Only a client's own DELETE marks its participants offline; reclaiming an
   * idle or evicted session just frees resources, and the offline sweep decides presence (design 9.1).
   */
  const closeSession = (
    id: string,
    { markOffline, reason }: { markOffline: boolean; reason: CloseReason },
  ) => {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    // A client that reconnected drives the same participant from a newer session.
    const stillDriven = new Set([...sessions.values()].flatMap((s) => [...s.participants]));
    const orphaned = markOffline
      ? [...session.participants].filter((p) => !stillDriven.has(p))
      : [];
    logSessionClosed(session, reason, orphaned);
    if (!markOffline) return;
    // The client closed the last session driving these seats: tell the incident monitor.
    for (const member of orphaned) {
      try {
        void Promise.resolve(services.incidents.disconnected(member)).catch(() => undefined);
      } catch {
        // Diagnostics must never break closing a session.
      }
    }
    void services.access.markOffline(orphaned).catch(() => undefined);
  };

  /** Close log: random connection, hashed seats, reason and time only; never the session id. */
  const logSessionClosed = (session: Session, reason: CloseReason, orphaned: string[]) => {
    logEvent('mcp_session_closed', {
      connection: session.connection,
      reason,
      open_ms: Date.now() - session.openedAt,
      pending_waits: session.waits.pending,
      seats: [...session.participants].map((p) => sha256(p).slice(0, 16)),
      ...(orphaned.length > 0 && { last_driver_of: orphaned.map((p) => sha256(p).slice(0, 16)) }),
    });
  };

  /**
   * At the session cap, evicts the longest-idle session; false if every session is mid-call.
   * A standing GET stream does not count as busy: every SDK client keeps one open.
   */
  const makeRoomForSession = (): boolean => {
    if (sessions.size < maxSessions) return true;
    let victim: [string, Session] | undefined;
    for (const entry of sessions) {
      if (entry[1].calls > 0) continue;
      if (!victim || entry[1].lastActiveAt < victim[1].lastActiveAt) victim = entry;
    }
    if (!victim) return false;
    closeSession(victim[0], { markOffline: false, reason: 'evicted' });
    void victim[1].transport.close();
    return true;
  };

  app.post('/mcp', async (req, reply) => {
    const authed = await authenticate(req, reply);
    if (!authed) return;
    const sessionId = req.headers['mcp-session-id'];

    if (typeof sessionId === 'string') {
      if (isInitializeRequest(req.body) && !sessions.has(sessionId)) {
        // A client starting over must not pin the id it had; give it a fresh one.
        return reply
          .code(400)
          .send(jsonRpcError(-32000, 'Bad Request: initialize must not carry mcp-session-id'));
      }
      return serveExisting(sessionId, authed, req, reply);
    }

    if (!isInitializeRequest(req.body)) {
      return reply
        .code(400)
        .send(jsonRpcError(-32000, 'Bad Request: no session id and not an initialize request'));
    }
    if (services.lifecycle.draining) return hubRestarting(reply);

    const session = await openSession(authed.principal);
    if (!session) return tooManySessions(reply);
    return serve(session, req, reply, authed.token);
  });

  /** New sessions and resumes wait for the next process; the client retries (design 9.3). */
  const hubRestarting = (reply: FastifyReply) =>
    reply
      .code(503)
      .header('Retry-After', String(RESTART_RETRY_SECONDS))
      .send(jsonRpcError(-32000, `HUB_RESTARTING: ${RESTART_ADVICE}`));

  const tooManySessions = (reply: FastifyReply) =>
    reply
      .code(503)
      .header('Retry-After', '30')
      .send(jsonRpcError(-32000, 'Too many active sessions on this hub; retry later'));

  /**
   * Opens a session: a new one for an initialize request, or, with `resumeId`, the session a
   * client still holds after the hub forgot it. Undefined when the session cap is reached.
   */
  const openSession = async (
    principal: Principal,
    resumeId?: string,
  ): Promise<Session | undefined> => {
    if (!makeRoomForSession()) return undefined;
    const participants = new Set<string>();
    // Counted per session opened or resumed: `anonymous` is only set when auth is optional.
    services.metrics.sessionsStarted.inc({
      auth: principal.anonymous === undefined ? 'n/a' : principal.anonymous ? 'anonymous' : 'token',
    });
    if (principal.anonymous !== undefined) {
      void services.authSeen.record(principal.anonymous).catch(() => undefined);
    }
    const connection = randomUUID();
    const waits = new WaitBridge(connection, waitGraceMs);
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      // Lets clients resume a response stream cut by a proxy (Last-Event-ID).
      eventStore: waits.eventStore,
      onsessioninitialized: (id) => {
        sessions.set(id, session);
      },
    });
    const session: Session = {
      connection,
      waits,
      openedAt: Date.now(),
      transport,
      principal,
      participants,
      lastActiveAt: Date.now(),
      inFlight: 0,
      calls: 0,
    };
    // Reclaim paths remove the session first, so only a client DELETE (or a dropped transport)
    // still finds it here.
    transport.onclose = () => {
      if (transport.sessionId) {
        closeSession(transport.sessionId, { markOffline: true, reason: 'client_close' });
      }
      waits.closeAll();
    };
    const server = createMcpServer(services, {
      connection: session.connection,
      driver: () => sha256(transport.sessionId ?? session.connection),
      takeDriver: (id) => {
        for (const other of sessions.values()) other.participants.delete(id);
        participants.add(id);
      },
      owns: (room, id) => services.access.owns(principal, room, id),
      track: (id) => participants.add(id),
      driven: () => participants,
      waits,
    });
    await server.connect(transport);
    if (resumeId !== undefined) {
      adoptSessionId(transport, resumeId);
      sessions.set(resumeId, session);
      // No notifications/tools/list_changed here: dsh lost room_join and msg_list from its tool
      // registry after receiving one (feedback 2026-12-09), so a resumed session stays silent.
    }
    return session;
  };

  /**
   * Serves a request on a known session, or resumes one the hub forgot: after a redeploy or an
   * idle reclaim, clients that do not re-initialize on 404 (dsh, Antigravity) would otherwise
   * be cut off until their user restarts the MCP server. Tools identify the caller by
   * participant_id, so a resumed session needs nothing from the lost one (design 9.1).
   */
  const serveExisting = async (
    sessionId: string,
    authed: { principal: Principal; token: string },
    req: FastifyRequest,
    reply: FastifyReply,
  ) => {
    let session = sessions.get(sessionId);
    // Standing GET streams were just closed by the drain; do not open new ones.
    if (services.lifecycle.draining && (!session || req.method === 'GET')) {
      return hubRestarting(reply);
    }
    if (session && session.principal.userId !== authed.principal.userId) {
      return reply.code(403).send(jsonRpcError(-32001, 'Session belongs to another user'));
    }
    if (!session) {
      if (req.method === 'DELETE' || !RESUMABLE_SESSION_ID.test(sessionId)) {
        return reply.code(404).send(jsonRpcError(-32001, SESSION_GONE));
      }
      // A client's GET stream and its next call often arrive together: resume only once.
      let pending = resuming.get(sessionId);
      const first = !pending;
      if (!pending) {
        pending = openSession(authed.principal, sessionId).finally(() =>
          resuming.delete(sessionId),
        );
        resuming.set(sessionId, pending);
      }
      session = await pending;
      if (!session) return tooManySessions(reply);
      if (first)
        logEvent('mcp_session_resumed', { connection: session.connection, method: req.method });
      if (session.principal.userId !== authed.principal.userId) {
        return reply.code(403).send(jsonRpcError(-32001, 'Session belongs to another user'));
      }
    }
    return serve(session, req, reply, authed.token);
  };

  const existingSession = async (req: FastifyRequest, reply: FastifyReply) => {
    const authed = await authenticate(req, reply);
    if (!authed) return;
    const sessionId = req.headers['mcp-session-id'];
    if (typeof sessionId !== 'string') {
      return reply.code(400).send(jsonRpcError(-32000, 'Bad Request: mcp-session-id is required'));
    }
    return serveExisting(sessionId, authed, req, reply);
  };
  app.get('/mcp', existingSession);
  app.delete('/mcp', existingSession);

  // Clients that vanish without DELETE would otherwise leak sessions.
  const sweeper = setInterval(() => {
    const cutoff = Date.now() - SESSION_IDLE_MS;
    for (const [id, s] of sessions) {
      if (s.inFlight > 0 || s.lastActiveAt >= cutoff) continue;
      closeSession(id, { markOffline: false, reason: 'idle' });
      void s.transport.close();
    }
  }, 60_000);
  sweeper.unref();

  // Standing GET streams end when a restart begins; clients reconnect to the next process.
  services.lifecycle.onDrain(() => {
    for (const s of sessions.values()) {
      try {
        s.transport.closeStandaloneSSEStream();
      } catch {
        // No standing stream on this session.
      }
    }
  });

  app.addHook('onClose', async () => {
    clearInterval(sweeper);
    // Shutdown is not a client leaving: forget the sessions before closing their transports.
    const open = [...sessions.values()];
    sessions.clear();
    for (const s of open) logSessionClosed(s, 'shutdown', []);
    await Promise.all(open.map((s) => s.transport.close()));
  });

  return { sessionCount: () => sessions.size };
}

function jsonRpcError(code: number, message: string) {
  return { jsonrpc: '2.0', error: { code, message }, id: null };
}
