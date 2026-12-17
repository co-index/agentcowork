import http from 'node:http';
import type { JoinResult } from '@agentcowork/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHub, type Hub } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { HostTokenAuth } from '../src/infra/auth/host-token-auth.js';

// Real sockets: a msg_wait POST whose response is cut must stop waiting after a short grace,
// without touching the session's other calls, a resume by Last-Event-ID or an MCP cancel.

const GRACE_MS = 400;
const auth = new HostTokenAuth();
const SESSION = 'wait-disconnect-session-0001';
const bob = { userId: 'u_bob', name: 'bob', scope: 'personal' as const };

let hub: Hub;
let port: number;
let warn: { mock: { calls: unknown[][] }; mockRestore: () => void };

beforeEach(async () => {
  process.env.AGENTCOWORK_WAIT_GRACE_MS = String(GRACE_MS);
  hub = createHub(
    loadConfig('host', {
      port: 0,
      bind: '127.0.0.1',
      dbPath: ':memory:',
      waitMaxSeconds: 600,
      heartbeatSeconds: 0,
      webRoot: undefined,
    }),
    auth,
  );
  port = await hub.listen();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
  warn.mockRestore();
  delete process.env.AGENTCOWORK_WAIT_GRACE_MS;
  await hub.close();
});

interface Sse {
  req: http.ClientRequest;
  res: Promise<http.IncomingMessage>;
  text: () => string;
  until: (re: RegExp, ms?: number) => Promise<RegExpMatchArray>;
  cut: () => void;
}

/** A raw Streamable HTTP request whose response stream the test reads and can cut. */
function open(
  method: 'POST' | 'GET' | 'DELETE',
  headers: Record<string, string>,
  body?: object,
): Sse {
  let buffer = '';
  const req = http.request({
    host: '127.0.0.1',
    port,
    path: '/mcp',
    method,
    agent: false,
    headers: {
      authorization: `Bearer ${auth.token}`,
      accept: 'application/json, text/event-stream',
      'mcp-session-id': SESSION,
      'mcp-protocol-version': '2025-11-25',
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
  });
  const res = new Promise<http.IncomingMessage>((resolve, reject) => {
    req.on('response', (r) => {
      r.setEncoding('utf8');
      r.on('data', (d: string) => (buffer += d));
      r.on('error', () => undefined);
      resolve(r);
    });
    req.on('error', reject);
  });
  res.catch(() => undefined);
  req.end(body ? JSON.stringify(body) : undefined);
  return {
    req,
    res,
    text: () => buffer,
    until: async (re, ms = 3000) => {
      const end = Date.now() + ms;
      for (;;) {
        const m = re.exec(buffer);
        if (m) return m;
        if (Date.now() > end) throw new Error(`timed out waiting for ${re}; got: ${buffer}`);
        await sleep(10);
      }
    },
    cut: () => {
      req.destroy();
    },
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const call = (id: number, name: string, args: object) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: args },
});

async function tool<T>(id: number, name: string, args: object): Promise<T> {
  const sse = open('POST', {}, call(id, name, args));
  const m = await sse.until(/data: (\{.*"result".*\})\n/);
  const parsed = JSON.parse(m[1]!) as { result: { content: { text: string }[] } };
  return JSON.parse(parsed.result.content[0]!.text) as T;
}

const waitCall = (id: number, joined: JoinResult) =>
  call(id, 'msg_wait', {
    room: joined.room.slug,
    participant_id: joined.participant_id,
    after_seq: joined.sync.current_seq,
    timeout_seconds: 60,
  });

async function newRoom(title: string): Promise<JoinResult> {
  return tool<JoinResult>(1, 'room_create', { title, role: 'backend' });
}

const isWaiting = (j: JoinResult) => hub.services.access.isWaiting(j.participant_id);

async function until(cond: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await sleep(10);
  }
}

const primingId = (s: Sse) => s.until(/id: (\S+)\n/).then((m) => m[1]!);
const joinRoom = (j: JoinResult) =>
  hub.services.rooms.join(bob, { room: j.room.slug, role: 'frontend' });
const events = () =>
  warn.mock.calls.flatMap((c) => {
    try {
      return [JSON.parse(String(c[0])) as Record<string, unknown>];
    } catch {
      return [];
    }
  });
const eventNames = () => events().map((e) => e.event);

describe('msg_wait response cut before it finished (design 9.1.1)', () => {
  it('stops a lone cut wait after the grace', async () => {
    const a = await newRoom('cut alone');
    const sse = open('POST', {}, waitCall(10, a));
    await primingId(sse);
    await until(() => isWaiting(a));

    sse.cut();
    // Still held during the grace, so a quick reconnect can pick it up.
    await sleep(GRACE_MS / 4);
    expect(isWaiting(a)).toBe(true);
    await until(() => !isWaiting(a), GRACE_MS * 5);

    const names = eventNames();
    expect(names).toContain('mcp_wait_stream_lost');
    expect(names).toContain('mcp_wait_interrupted');
    const stopped = events().find((e) => e.event === 'mcp_wait_interrupted')!;
    expect(stopped.reason).toBe('response_disconnected');
    const seat = (await hub.services.repo.findParticipant(a.participant_id))!;
    expect(hub.services.access.presence(seat)?.state).toBe('interrupted');
    expect(seat.lastSeenSeq).toBe(a.sync.current_seq);
    expect(stopped.seat).toMatch(/^[0-9a-f]{16}$/);
    expect(stopped.connection).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('does not touch other calls of the same session, nor a finished response', async () => {
    const a = await newRoom('iso a');
    const b = await newRoom('iso b');
    const waitA = open('POST', {}, waitCall(11, a));
    const waitB = open('POST', {}, waitCall(12, b));
    await Promise.all([primingId(waitA), primingId(waitB)]);
    await until(() => isWaiting(a) && isWaiting(b));

    waitA.cut();
    await until(() => !isWaiting(a), GRACE_MS * 5);
    // Past the grace: the neighbour on the same session is still waiting and still answers.
    expect(isWaiting(b)).toBe(true);
    const list = await tool<{ rooms: unknown[] }>(13, 'room_list', {});
    expect(list.rooms.length).toBeGreaterThanOrEqual(2);

    await joinRoom(b);
    const got = await waitB.until(/"result":.*\n/);
    expect(got[0]).toContain('messages');
    expect(eventNames().filter((n) => n === 'mcp_wait_interrupted')).toHaveLength(1);
    // The finished wait released all state.
    await until(() => !isWaiting(b));
  });

  it('keeps the wait when the same stream resumes with Last-Event-ID, and survives a second cut', async () => {
    const a = await newRoom('resume');
    const sse = open('POST', {}, waitCall(14, a));
    const lastId = await primingId(sse);
    await until(() => isWaiting(a));

    sse.cut();
    await sleep(GRACE_MS / 4);
    const resumed = open('GET', { 'last-event-id': lastId });
    expect((await resumed.res).statusCode).toBe(200);
    // Well past the first grace: the resume cancelled it.
    await sleep(GRACE_MS * 2);
    expect(isWaiting(a)).toBe(true);
    expect(eventNames()).toContain('mcp_wait_resumed');
    expect(eventNames()).not.toContain('mcp_wait_interrupted');

    // The resumed stream can be cut again, and is then given its own grace.
    resumed.cut();
    await until(() => !isWaiting(a), GRACE_MS * 5);
    expect(eventNames()).toContain('mcp_wait_interrupted');
  });

  it('delivers the result over the resumed stream', async () => {
    const a = await newRoom('replay');
    const sse = open('POST', {}, waitCall(15, a));
    const lastId = await primingId(sse);
    await until(() => isWaiting(a));
    sse.cut();
    await sleep(GRACE_MS / 4);
    const resumed = open('GET', { 'last-event-id': lastId });
    await resumed.res;
    await joinRoom(a);
    const got = await resumed.until(/"result":.*\n/);
    expect(got[0]).toContain('messages');
    expect(eventNames()).not.toContain('mcp_wait_interrupted');
  });

  it('matches a resume to its own stream, not to any wait of the session', async () => {
    const a = await newRoom('stream a');
    const b = await newRoom('stream b');
    const waitA = open('POST', {}, waitCall(16, a));
    const waitB = open('POST', {}, waitCall(17, b));
    const [idA, idB] = await Promise.all([primingId(waitA), primingId(waitB)]);
    await until(() => isWaiting(a) && isWaiting(b));

    waitA.cut();
    waitB.cut();
    await sleep(GRACE_MS / 4);
    // Only B comes back; A's grace keeps running.
    const resumedB = open('GET', { 'last-event-id': idB });
    await resumedB.res;
    expect(idA).not.toBe(idB);
    await until(() => !isWaiting(a), GRACE_MS * 5);
    await sleep(GRACE_MS);
    expect(isWaiting(b)).toBe(true);
    resumedB.cut();
    await until(() => !isWaiting(b), GRACE_MS * 5);
  });

  it('a resume that is refused does not keep the wait alive indefinitely', async () => {
    const a = await newRoom('refused');
    const sse = open('POST', {}, waitCall(18, a));
    const lastId = await primingId(sse);
    await until(() => isWaiting(a));
    sse.cut();
    // A GET with a bogus event id finds no stream and rescues nothing.
    const bogus = open('GET', { 'last-event-id': `${lastId}_nope` });
    expect((await bogus.res).statusCode).toBe(400);
    await until(() => !isWaiting(a), GRACE_MS * 5);
  });

  it('an explicit MCP cancel stops the wait at once, without the grace', async () => {
    const a = await newRoom('cancel');
    const sse = open('POST', {}, waitCall(19, a));
    await primingId(sse);
    await until(() => isWaiting(a));

    const started = Date.now();
    const cancel = open('POST', {}, {
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 19, reason: 'user interrupt' },
    } as object);
    expect((await cancel.res).statusCode).toBe(202);
    await until(() => !isWaiting(a), GRACE_MS * 5);
    expect(Date.now() - started).toBeLessThan(GRACE_MS);
    const stopped = events().find((e) => e.event === 'mcp_wait_interrupted')!;
    expect(stopped.reason).toBe('mcp_cancelled');
    sse.cut();
  });

  it('logs no session id, tool arguments or credentials', async () => {
    const a = await newRoom('secret-title-xyz');
    const sse = open('POST', {}, waitCall(20, a));
    await primingId(sse);
    await until(() => isWaiting(a));
    sse.cut();
    await until(() => !isWaiting(a), GRACE_MS * 5);
    await sleep(50);
    const logged = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).toContain('mcp_wait_interrupted');
    for (const forbidden of [SESSION, auth.token, a.participant_id, a.room.slug, 'secret-title']) {
      expect(logged).not.toContain(forbidden);
    }
  });

  it('a client DELETE reports the seats it was last driving and stops its waits', async () => {
    const disconnected = vi.spyOn(hub.services.incidents, 'disconnected');
    const a = await newRoom('delete');
    const sse = open('POST', {}, waitCall(21, a));
    await primingId(sse);
    await until(() => isWaiting(a));

    const del = open('DELETE', {});
    expect((await del.res).statusCode).toBe(200);
    await until(() => !isWaiting(a), GRACE_MS * 5);
    expect(disconnected).toHaveBeenCalledTimes(1);
    expect(disconnected).toHaveBeenCalledWith(a.participant_id);
    const closed = events().find((e) => e.event === 'mcp_session_closed')!;
    expect(closed.reason).toBe('client_close');
    expect(JSON.stringify(closed)).not.toContain(SESSION);
    expect(events().find((e) => e.event === 'mcp_wait_interrupted')?.reason).toBe('session_closed');
  });
});
