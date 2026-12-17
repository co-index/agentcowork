import type { JoinResult } from '@agentcowork/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createHub, type Hub } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { BootstrapTokenAuth, OpenAccessAuth } from '../src/infra/auth/host-token-auth.js';
import { OptionalTokenAuth } from '../src/infra/auth/optional-auth.js';
import type { AuthProvider } from '../src/services/ports.js';

// none / optional / token (required) matrix, design 11.3 and 11.4.
const TOKEN = 'acw_test_token';
let hub: Hub | undefined;

afterEach(async () => {
  await hub?.close();
  hub = undefined;
});

async function start(mode: 'none' | 'optional' | 'token') {
  const config = loadConfig(
    'server',
    {
      port: 0,
      bind: '127.0.0.1',
      dbPath: ':memory:',
      waitMaxSeconds: 1,
      heartbeatSeconds: 0,
      publicUrl: 'https://hub.example.test/',
    },
    { AGENTCOWORK_AUTH: mode, AGENTCOWORK_TOKEN: TOKEN },
  );
  const auth: AuthProvider =
    mode === 'none'
      ? new OpenAccessAuth()
      : mode === 'optional'
        ? new OptionalTokenAuth(new BootstrapTokenAuth(TOKEN))
        : new BootstrapTokenAuth(TOKEN);
  hub = createHub(config, auth);
  return `http://127.0.0.1:${await hub.listen()}`;
}

const bearer = (token?: string): Record<string, string> =>
  token === undefined ? {} : { authorization: `Bearer ${token}` };

async function connect(base: string, token?: string): Promise<Client> {
  const client = new Client({ name: 'matrix-agent', version: '0.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: bearer(token) },
    }),
  );
  return client;
}

async function callTool(client: Client, name: string, args: Record<string, unknown>) {
  const res = await client.callTool({ name, arguments: args });
  return JSON.parse((res.content as { text: string }[])[0]!.text) as Record<string, unknown>;
}

describe('OptionalTokenAuth', () => {
  const auth = new OptionalTokenAuth(new BootstrapTokenAuth(TOKEN));

  it('accepts a valid token, allows none, rejects a wrong token', async () => {
    expect(await auth.authenticate(TOKEN)).toMatchObject({ userId: 'host', anonymous: false });
    expect(await auth.authenticate(undefined)).toMatchObject({ userId: 'host', anonymous: true });
    expect(await auth.authenticate('wrong')).toBeUndefined();
  });
});

describe('config', () => {
  it('knows the three modes and refuses the relaxed ones on a host', () => {
    expect(loadConfig('server', {}, { AGENTCOWORK_AUTH: 'optional' }).auth).toBe('optional');
    expect(() => loadConfig('host', {}, { AGENTCOWORK_AUTH: 'optional' })).toThrow(/serve command/);
    expect(() => loadConfig('server', {}, { AGENTCOWORK_AUTH: 'maybe' })).toThrow(/optional/);
  });
});

describe.each([
  { mode: 'none', anonymousMcp: true, anonymousRest: true, wrongTokenOk: true },
  { mode: 'optional', anonymousMcp: true, anonymousRest: true, wrongTokenOk: false },
  { mode: 'token', anonymousMcp: false, anonymousRest: false, wrongTokenOk: false },
] as const)('AGENTCOWORK_AUTH=$mode', ({ mode, anonymousMcp, anonymousRest, wrongTokenOk }) => {
  it('REST: token, no token and wrong token', async () => {
    const base = await start(mode);
    const get = (token?: string) => fetch(`${base}/api/rooms`, { headers: bearer(token) });
    expect((await get(TOKEN)).status).toBe(200);
    expect((await get()).status).toBe(anonymousRest ? 200 : 401);
    expect((await get('wrong')).status).toBe(wrongTokenOk ? 200 : 401);
  });

  it('MCP: token, no token and wrong token', async () => {
    const base = await start(mode);
    const withToken = await connect(base, TOKEN);
    expect((await withToken.listTools()).tools.length).toBeGreaterThan(10);
    if (anonymousMcp) expect(await connect(base)).toBeDefined();
    else await expect(connect(base)).rejects.toThrow();
    if (wrongTokenOk) expect(await connect(base, 'wrong')).toBeDefined();
    else await expect(connect(base, 'wrong')).rejects.toThrow();
  });

  it('/metrics: open only without authentication', async () => {
    const base = await start(mode);
    expect((await fetch(`${base}/metrics`, { headers: bearer(TOKEN) })).status).toBe(200);
    expect((await fetch(`${base}/metrics`)).status).toBe(mode === 'none' ? 200 : 401);
  });

  it('only an optional hub adds auth_notice, and only for callers without a token', async () => {
    const base = await start(mode);
    const notices: Record<string, unknown> = {};
    for (const [who, token] of [
      ['token', TOKEN],
      ['anonymous', undefined],
    ] as const) {
      if (who === 'anonymous' && !anonymousMcp) continue;
      const client = await connect(base, token);
      const joined = (await callTool(client, 'room_create', {
        title: `Room of ${who}`,
        role: 'backend',
      })) as unknown as JoinResult & { auth_notice?: string };
      const waited = await callTool(client, 'msg_wait', {
        room: joined.room.slug,
        participant_id: joined.participant_id,
        after_seq: 999_999,
        timeout_seconds: 1,
      });
      notices[who] = { create: joined.auth_notice, wait: waited.auth_notice };
      const found = (await callTool(client, 'room_join', {
        room: joined.room.slug,
        role: 'backend',
        participant_id: joined.participant_id,
      })) as { auth_notice?: string };
      (notices[who] as Record<string, unknown>).join = found.auth_notice;
      await client.close();
    }
    const expectNotice = mode === 'optional';
    const anon = notices.anonymous as Record<string, string | undefined> | undefined;
    if (anon) {
      for (const where of ['create', 'wait', 'join'] as const) {
        if (expectNotice) {
          expect(anon[where]).toContain('https://hub.example.test/#/connect');
          expect(anon[where]).toContain('token');
        } else {
          expect(anon[where]).toBeUndefined();
        }
      }
    }
    expect(notices.token).toEqual({ create: undefined, wait: undefined, join: undefined });
  });

  it('GET /api/version tells the Web which mode this is', async () => {
    const base = await start(mode);
    const res = await fetch(`${base}/api/version`, { headers: bearer(TOKEN) });
    expect(await res.json()).toMatchObject({ auth: mode, version: expect.any(String) });
  });
});

describe('anonymous versus token sessions (optional)', () => {
  it('deploy-check reports both counts for the last 7 days', async () => {
    const base = await start('optional');
    await (await connect(base)).close();
    await (await connect(base)).close();
    await (await connect(base, TOKEN)).close();
    // Recording is fire-and-forget; wait for the database writes.
    await new Promise((r) => setTimeout(r, 50));
    const body = (await (
      await fetch(`${base}/api/admin/deploy-check`, { headers: bearer(TOKEN) })
    ).json()) as { auth: Record<string, unknown>; backup: { enabled: boolean } };
    expect(body.auth).toEqual({
      mode: 'optional',
      anonymous_sessions_7d: 2,
      token_sessions_7d: 1,
    });
    expect(body.backup).toEqual({ enabled: false });
    const metrics = await (await fetch(`${base}/metrics`, { headers: bearer(TOKEN) })).text();
    expect(metrics).toContain('agentcowork_mcp_sessions_started_total{auth="anonymous"} 2');
    expect(metrics).toContain('agentcowork_mcp_sessions_started_total{auth="token"} 1');
  });

  it('counts nothing under none, which behaves as before', async () => {
    const base = await start('none');
    await (await connect(base)).close();
    await new Promise((r) => setTimeout(r, 50));
    const body = (await (await fetch(`${base}/api/admin/deploy-check`)).json()) as {
      auth: Record<string, unknown>;
    };
    expect(body.auth).toEqual({ mode: 'none', anonymous_sessions_7d: 0, token_sessions_7d: 0 });
  });
});
