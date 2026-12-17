import type { JoinResult } from '@agentcowork/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHub, type Hub } from '../src/app.js';
import { DEFAULT_LIMITS, loadConfig } from '../src/config.js';
import { HostTokenAuth } from '../src/infra/auth/host-token-auth.js';

const auth = new HostTokenAuth();
let hub: Hub;
let base: string;

beforeEach(async () => {
  // Only the sweeper's clock is faked; sockets keep running on real timers.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  hub = createHub(
    loadConfig('host', {
      port: 0,
      bind: '127.0.0.1',
      dbPath: ':memory:',
      waitMaxSeconds: 3,
      heartbeatSeconds: 0,
      webRoot: undefined,
      limits: { ...DEFAULT_LIMITS, maxSessions: 2 },
    }),
    auth,
  );
  base = `http://127.0.0.1:${await hub.listen()}`;
});

afterEach(async () => {
  await hub.close();
  vi.useRealTimers();
});

async function connect() {
  const client = new Client({ name: 'reclaim', version: '0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${auth.token}` } },
    }),
  );
  return client;
}

async function createRoom(client: Client): Promise<JoinResult> {
  const res = await client.callTool({
    name: 'room_create',
    arguments: { title: 'reclaim', role: 'backend' },
  });
  return JSON.parse((res.content as { text: string }[])[0]!.text) as JoinResult;
}

const statusOf = async (id: string) => (await hub.services.repo.findParticipant(id))?.status;

describe('session reclaim and presence (design 9.1)', () => {
  it('an evicted session leaves its participant online', async () => {
    const first = await connect();
    const joined = await createRoom(first);
    await connect();
    await connect(); // cap is 2: the idle first session is evicted
    await new Promise((r) => setTimeout(r, 100));
    expect(await statusOf(joined.participant_id)).toBe('online');
    // Its client is not cut off: the next call resumes the session (evicting another idle one).
    expect((await first.listTools()).tools.length).toBeGreaterThan(0);
  });

  it('an idle session swept after 30 minutes leaves its participant online and resumes', async () => {
    // Raw requests: an SDK client keeps a standing GET stream open, which protects a session
    // from the sweeper.
    const rpc = async (body: object, sessionId?: string) =>
      fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${auth.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
        },
        body: JSON.stringify(body),
      });
    const init = await rpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'raw', version: '0' },
      },
    });
    const sessionId = init.headers.get('mcp-session-id')!;
    await init.text();
    const created = await rpc(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'room_create', arguments: { title: 'idle', role: 'backend' } },
      },
      sessionId,
    );
    const text = await created.text();
    const joined = JSON.parse(/data: (.*)/.exec(text)![1]!).result.content[0].text as string;
    const participantId = (JSON.parse(joined) as JoinResult).participant_id;

    vi.advanceTimersByTime(32 * 60_000);
    await new Promise((r) => setTimeout(r, 100));
    expect(await statusOf(participantId)).toBe('online');
    // The client keeps using its session id, which the hub resumes instead of answering 404.
    const after = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, sessionId);
    expect(after.status).toBe(200);
    expect(await after.text()).toContain('room_join');
  });

  it('a client DELETE still marks its participant offline', async () => {
    const client = await connect();
    const joined = await createRoom(client);
    await (client.transport as StreamableHTTPClientTransport).terminateSession();
    await new Promise((r) => setTimeout(r, 100));
    expect(await statusOf(joined.participant_id)).toBe('offline');
  });
});
