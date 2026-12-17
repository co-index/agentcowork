import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JoinResult, SyncContext, WaitResult } from '@agentcowork/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHub } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { HostTokenAuth } from '../src/infra/auth/host-token-auth.js';

/** Deploys must not cut the discussion (design 9.3). */

const TOKEN = 'acw_host_graceful_restart_token';
const LONG_WAIT = { timeout: 600_000 };
const dirs: string[] = [];
const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function dbPath() {
  const dir = mkdtempSync(join(tmpdir(), 'agentcowork-drain-'));
  dirs.push(dir);
  return join(dir, 'host.db');
}

async function startHub(path: string, port = 0, drainSeconds = 3) {
  const hub = createHub(
    loadConfig('host', {
      port,
      bind: '127.0.0.1',
      dbPath: path,
      token: TOKEN,
      waitMaxSeconds: 600,
      heartbeatSeconds: 0,
      drainSeconds,
      webRoot: undefined,
    }),
    new HostTokenAuth(TOKEN),
  );
  const boundPort = await hub.listen();
  cleanups.push(() => hub.close());
  return { hub, port: boundPort, base: `http://127.0.0.1:${boundPort}` };
}

async function connect(base: string): Promise<Client> {
  const client = new Client({ name: 'drain-test', version: '0.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
    }),
  );
  cleanups.push(() => client.close());
  return client;
}

async function raw<T>(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  opts?: { timeout: number },
): Promise<{ isError: boolean; data: T }> {
  const res = await client.callTool({ name, arguments: args }, undefined, opts);
  const content = res.content as { text: string }[];
  return { isError: res.isError === true, data: JSON.parse(content[0]!.text) as T };
}

const call = async <T>(
  c: Client,
  name: string,
  args: Record<string, unknown>,
  o?: { timeout: number },
) => (await raw<T>(c, name, args, o)).data;

async function twoMembers(base: string) {
  const backend = await connect(base);
  const frontend = await connect(base);
  const created = await call<JoinResult>(backend, 'room_create', {
    title: 'Drain',
    role: 'backend',
    slug: 'REQ-DRAIN',
  });
  const joined = await call<JoinResult>(frontend, 'room_join', {
    room: 'REQ-DRAIN',
    role: 'frontend',
  });
  return { backend, frontend, created, joined };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('graceful restart', () => {
  it('answers waits normally, refuses new work, ends streams, and the room carries on', async () => {
    const path = dbPath();
    const first = await startHub(path);
    const { backend, frontend, created, joined } = await twoMembers(first.base);
    const auth = { authorization: `Bearer ${TOKEN}` };

    // A room event stream and a raw standing MCP GET stream are open when the drain starts.
    const sse = await fetch(`${first.base}/api/rooms/REQ-DRAIN/events`, { headers: auth });
    const sseText = sse.text();
    const mcpGet = await fetch(`${first.base}/mcp`, {
      headers: {
        ...auth,
        accept: 'text/event-stream',
        'mcp-session-id': (frontend.transport as StreamableHTTPClientTransport).sessionId!,
      },
    });
    const mcpGetText = mcpGet.text();

    // frontend is in a long msg_wait.
    const waiting = call<WaitResult>(
      frontend,
      'msg_wait',
      {
        room: 'REQ-DRAIN',
        participant_id: joined.participant_id,
        after_seq: joined.sync.current_seq,
        timeout_seconds: 600,
      },
      LONG_WAIT,
    );
    await sleep(150);
    expect((await first.hub.services.deployCheck.check()).pending_waits).toBe(1);

    const started = Date.now();
    const draining = first.hub.drain();
    const result = await waiting;
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result).toMatchObject({
      timed_out: true,
      hub_restarting: true,
      next_action: {
        do: 'wait',
        why: 'The hub is restarting for an update: call msg_wait again in a few seconds.',
      },
    });
    expect(result.hint).toContain('few seconds');
    expect(result.hint).toContain('10 minutes');
    // The same signal carries the 120 second grading, so a calm recovery is not reported.
    expect(result.hint).toContain('120 seconds');
    expect(result.hint).toContain('do not report');
    expect(result.feedback_check).toBeUndefined();
    await draining;
    // The member's presence bookkeeping still ran.
    expect((await first.hub.services.repo.findParticipant(joined.participant_id))?.status).toBe(
      'online',
    );

    // New tool calls are told to come back.
    const refused = await raw<{ error: string; message: string; retry_after_seconds: number }>(
      backend,
      'msg_list',
      { room: 'REQ-DRAIN', participant_id: created.participant_id, after_seq: 0 },
    );
    expect(refused.isError).toBe(true);
    expect(refused.data).toMatchObject({ error: 'HUB_RESTARTING', retry_after_seconds: 10 });
    expect(refused.data.message).toContain('10 minutes');
    expect(refused.data.message).toContain('120 seconds');
    expect(refused.data.message).toContain('before replaying');

    // Probes, REST writes and new MCP sessions.
    for (const probe of ['/healthz', '/ping']) {
      const res = await fetch(`${first.base}${probe}`);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ok: false, draining: true });
    }
    // keep-alive.sh probes the skill version: it must see the hub as down too.
    const skillProbe = await fetch(`${first.base}/skill/version`);
    expect([503, 404]).toContain(skillProbe.status);
    const rest = await fetch(`${first.base}/api/rooms/REQ-DRAIN/pause`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(rest.status).toBe(503);
    expect(rest.headers.get('retry-after')).toBe('10');
    expect(await rest.json()).toMatchObject({ error: 'HUB_RESTARTING', retry_after_seconds: 10 });
    const check = await fetch(`${first.base}/api/admin/deploy-check`, { headers: auth });
    expect(await check.json()).toMatchObject({ draining: true, pending_waits: 0 });
    const init = await fetch(`${first.base}/mcp`, {
      method: 'POST',
      headers: {
        ...auth,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'x', version: '0' },
        },
      }),
    });
    expect(init.status).toBe(503);
    expect(init.headers.get('retry-after')).toBe('10');

    // Streams ended; the room stream said why.
    expect(await sseText).toContain('event: restarting\ndata: {}\n\n');
    await mcpGetText;

    const closeStarted = Date.now();
    await first.hub.close();
    expect(Date.now() - closeStarted).toBeLessThan(3000);

    // The next process takes over the same database and port; old sessions resume.
    const second = await startHub(path, first.port);
    const again = await call<WaitResult>(frontend, 'msg_wait', {
      room: 'REQ-DRAIN',
      participant_id: joined.participant_id,
      after_seq: result.sync.current_seq,
      timeout_seconds: 1,
    });
    expect(again.hub_restarting).toBeUndefined();
    expect(again.timed_out).toBe(true);
    await call<unknown>(frontend, 'msg_post', {
      room: 'REQ-DRAIN',
      participant_id: joined.participant_id,
      content: 'back after the restart',
      kind: 'chat',
      expected_last_seq: again.sync.current_seq,
      reply_token: again.sync.reply_token,
    });
    const seen = await second.hub.services.repo.listMessages(
      (await second.hub.services.repo.findRoom('REQ-DRAIN'))!.id,
      { afterSeq: 0, limit: 100 },
    );
    expect(seen.some((m) => m.content === 'back after the restart')).toBe(true);
    // Nobody said anything about the restart in the room.
    expect(seen.some((m) => m.senderType === 'system' && /restart/i.test(m.content))).toBe(false);
  });

  it('lets a call that was already running finish and keeps its result', async () => {
    const path = dbPath();
    const { hub, base } = await startHub(path);
    const { frontend, joined } = await twoMembers(base);
    const original = hub.services.repo.appendMessage.bind(hub.services.repo);
    let reached = false;
    vi.spyOn(hub.services.repo, 'appendMessage').mockImplementation(async (m) => {
      reached = true;
      await sleep(400);
      return original(m);
    });

    const posting = raw<{ seq: number }>(frontend, 'msg_post', {
      room: 'REQ-DRAIN',
      participant_id: joined.participant_id,
      content: 'in flight during drain',
      kind: 'chat',
      expected_last_seq: (joined.sync as SyncContext).current_seq,
      reply_token: (joined.sync as SyncContext).reply_token,
    });
    while (!reached) await sleep(10);
    expect(hub.services.lifecycle.inFlightCalls).toBe(1);
    expect((await hub.services.deployCheck.check()).safe).toBe(false);

    await hub.drain();
    const done = await posting;
    expect(done.isError).toBe(false);
    expect(done.data.seq).toBeGreaterThan(0);
    const room = (await hub.services.repo.findRoom('REQ-DRAIN'))!;
    const stored = await hub.services.repo.listMessages(room.id, { afterSeq: 0, limit: 100 });
    expect(stored.some((m) => m.content === 'in flight during drain')).toBe(true);
  });

  it('closes within the drain deadline even when a call never finishes', async () => {
    const path = dbPath();
    const { hub, base } = await startHub(path, 0, 1);
    const { frontend, joined } = await twoMembers(base);
    vi.spyOn(hub.services.repo, 'appendMessage').mockImplementation(() => new Promise(() => {}));
    const stuck = raw(frontend, 'msg_post', {
      room: 'REQ-DRAIN',
      participant_id: joined.participant_id,
      content: 'never stored',
      kind: 'chat',
      expected_last_seq: joined.sync.current_seq,
      reply_token: joined.sync.reply_token,
    }).catch(() => undefined);
    await sleep(200);

    const started = Date.now();
    await hub.close();
    expect(Date.now() - started).toBeLessThan(3000);
    // The cut call fails or is abandoned client-side; it must not hang the hub.
    void stuck;
  });
});

describe('deploy-check route', () => {
  it('needs a token and reports the hub state', async () => {
    const { hub, base } = await startHub(dbPath());
    expect((await fetch(`${base}/api/admin/deploy-check`)).status).toBe(401);
    const res = await fetch(`${base}/api/admin/deploy-check`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    // toMatchObject: the route also reports the latest backup and auth statistics (additive).
    expect(await res.json()).toMatchObject({
      safe: true,
      in_flight_calls: 0,
      pending_waits: 0,
      active_rooms: [],
      online_members: 0,
      draining: false,
      backup: { enabled: true },
      auth: { mode: 'token', anonymous_sessions_7d: 0, token_sessions_7d: 0 },
    });
    await hub.close();
  });
});
