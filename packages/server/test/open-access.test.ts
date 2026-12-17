import type { JoinResult } from '@agentcowork/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHub, type Hub } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { OpenAccessAuth } from '../src/infra/auth/host-token-auth.js';

// AGENTCOWORK_AUTH=none (design 11.3): MCP and REST accept requests without a token.
let hub: Hub;
let base: string;

beforeAll(async () => {
  const config = loadConfig(
    'server',
    { port: 0, bind: '127.0.0.1', dbPath: ':memory:', waitMaxSeconds: 2, heartbeatSeconds: 0 },
    { AGENTCOWORK_AUTH: 'none' },
  );
  expect(config.auth).toBe('none');
  hub = createHub(config, new OpenAccessAuth());
  base = `http://127.0.0.1:${await hub.listen()}`;
});

afterAll(() => hub.close());

async function connect(headers: Record<string, string> = {}): Promise<Client> {
  const client = new Client({ name: 'open-agent', version: '0.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers } }),
  );
  return client;
}

describe('hub with authentication off', () => {
  it('lets an MCP client without a token create a room that REST then shows', async () => {
    const client = await connect();
    const res = await client.callTool({
      name: 'room_create',
      arguments: { title: 'No token needed', role: 'product' },
    });
    const created = JSON.parse((res.content as { text: string }[])[0]!.text) as JoinResult;
    expect(created.room.slug).toBeTruthy();
    await client.close();

    const list = await fetch(`${base}/api/rooms`);
    expect(list.status).toBe(200);
    const body = (await list.json()) as { rooms: { slug: string }[] };
    expect(body.rooms.map((r) => r.slug)).toContain(created.room.slug);
  });

  it('still accepts clients configured with a leftover token', async () => {
    const client = await connect({ Authorization: 'Bearer acw_old_token' });
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    await client.close();
    const res = await fetch(`${base}/api/rooms`, {
      headers: { authorization: 'Bearer acw_old_token' },
    });
    expect(res.status).toBe(200);
  });
});
