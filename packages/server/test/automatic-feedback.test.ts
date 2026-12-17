import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHub, type Hub } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { HostTokenAuth } from '../src/infra/auth/host-token-auth.js';

const room = 'TEST-AUTO';
const secret = 'synthetic-private-content';
let hub: Hub;
let client: Client;
let transport: StreamableHTTPClientTransport;
let auth: HostTokenAuth;
let ref: { room: string; participant_id: string };
const lines: string[] = [];

async function call(tool: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name: tool, arguments: args });
  return JSON.parse((result.content as { text: string }[])[0]!.text);
}

beforeEach(async () => {
  lines.length = 0;
  vi.spyOn(console, 'warn').mockImplementation((s) => {
    lines.push(String(s));
  });
  auth = new HostTokenAuth();
  hub = createHub(
    loadConfig('host', { port: 0, bind: '127.0.0.1', dbPath: ':memory:', heartbeatSeconds: 0 }),
    auth,
  );
  const url = new URL(`http://127.0.0.1:${await hub.listen()}/mcp`);
  client = new Client({ name: 'cursor', version: '1.2.3' });
  transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${auth.token}` } },
  });
  await client.connect(transport);
  const created = await call('room_create', {
    slug: room,
    role: 'backend',
    type: 'discussion',
    title: secret,
    client: { name: 'cursor', mode: 'foreground', skill_version: 'abc123' },
  });
  expect(created.feedback_check).toContain('feedback_submit');
  ref = { room, participant_id: created.participant_id };
});

afterEach(async () => {
  await client?.close();
  await hub?.close();
  vi.restoreAllMocks();
});

describe('automatic feedback over MCP', () => {
  it('links repeated sync errors to one diagnostic, then records recovery without posting anything extra', async () => {
    const post = {
      ...ref,
      content: secret,
      expected_last_seq: 0,
      reply_token: 'private-invalid-token',
    };
    for (let i = 0; i < 4; i++) {
      expect((await call('msg_post', post)).error).toBe('TOKEN_INVALID');
      if (i < 2) expect((await hub.services.feedback.list({})).feedback).toHaveLength(0);
    }
    const [row] = (await hub.services.feedback.list({ source: 'hub' })).feedback;
    expect(row).toMatchObject({
      occurrences: 1,
      member_count: 1,
      room_count: 1,
      events: [
        {
          source: 'hub',
          recovered: false,
          error_code: 'TOKEN_INVALID',
          client: { name: 'cursor', version: '1.2.3', mode: 'foreground', skill_version: 'abc123' },
        },
      ],
    });
    const id = row!.events![0]!.id;
    const linked = lines.map((s) => JSON.parse(s)).filter((e) => e.event_id === id);
    expect(linked.map((e) => e.event)).toEqual(['mcp_call', 'feedback_event']);
    const wait = await call('msg_wait', { ...ref, after_seq: 0, timeout_seconds: 1 });
    expect(wait.feedback_check).toBeUndefined();
    const ok = await call('msg_post', {
      ...post,
      expected_last_seq: wait.sync.current_seq,
      reply_token: wait.sync.reply_token,
    });
    expect(ok.error).toBeUndefined();
    expect(ok.sync.current_seq).toBe(wait.sync.current_seq + 1);
    expect((await hub.services.feedback.list({})).feedback[0]?.events?.[0]?.recovered).toBe(true);
    const logs = lines.join('\n');
    for (const sensitive of [
      secret,
      post.reply_token,
      ref.participant_id,
      auth.token,
      transport.sessionId!,
      wait.sync.reply_token,
    ])
      expect(logs).not.toContain(sensitive);
  });

  it('counts restored seats and reviews milestones once without changing next_action', async () => {
    for (let i = 0; i < 4; i++) {
      const result = await call('room_join', { ...ref, role: 'backend' });
      expect(result.resumed).toBeDefined();
      expect(result.feedback_check).toContain('recovery');
    }
    expect((await hub.services.feedback.list({})).feedback).toMatchObject([
      { occurrences: 1, title: expect.stringContaining('恢复身份') },
    ]);
    const result = await call('stage_set', { ...ref, stage: 'done' });
    expect(result.feedback_check).toContain('feedback_submit');
    const wait = await call('msg_wait', { ...ref, after_seq: 0, timeout_seconds: 1 });
    expect(wait.feedback_check).toBeUndefined();
    expect(wait.next_action.do).toBe('leave');
  });

  it('tells recovered seats that a normal restart recovery is not an issue, without dropping the check', async () => {
    const joined = await call('room_join', { ...ref, role: 'backend' });
    const wait = await call('msg_wait', { ...ref, after_seq: 0, timeout_seconds: 1 });
    expect(wait.feedback_check).toBeUndefined();
    for (const text of [
      joined.feedback_check,
      (await call('stage_set', { ...ref, stage: 'done' })).feedback_check,
    ]) {
      expect(text).toContain('feedback_submit');
      expect(text).toContain('restart');
    }
    expect(joined.feedback_check).toContain('120 seconds');
  });

  it('attributes unexpected tool failures but never stores the thrown error or room text', async () => {
    const spy = vi.spyOn(hub.services.board, 'get').mockRejectedValue(new Error(secret));
    for (let i = 0; i < 3; i++)
      expect((await client.callTool({ name: 'board_get', arguments: { room } })).isError).toBe(
        true,
      );
    const reports = await hub.services.feedback.list({});
    expect(reports.feedback).toMatchObject([
      { tool: 'board_get', error_code: 'INTERNAL', occurrences: 1 },
    ]);
    expect(JSON.stringify(reports)).not.toContain(secret);
    expect(lines.join('')).not.toContain(secret);
    spy.mockRestore();
    await call('board_get', { room });
    expect((await hub.services.feedback.list({})).feedback[0]?.events?.[0]?.recovered).toBe(true);
  });

  it('isolates failures of the diagnostic path and correlates REST 500s using server-generated ids', async () => {
    vi.spyOn(hub.services.incidents, 'observe').mockRejectedValue(new Error(secret));
    expect((await call('board_get', { room })).sections).toBeDefined();
    vi.spyOn(hub.services.feedback, 'list').mockRejectedValue(new Error(secret));
    const reply = await hub.http.inject({
      method: 'GET',
      url: `/api/feedback?q=${secret}`,
      headers: { authorization: `Bearer ${auth.token}`, 'x-request-id': secret },
    });
    expect(reply.statusCode).toBe(500);
    expect(lines.join('')).toContain(String(reply.headers['x-request-id']));
    expect(lines.join('')).not.toContain(secret);
  });
});
