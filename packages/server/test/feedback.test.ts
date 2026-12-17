import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHub, createServices, type Hub, type Services } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { HostTokenAuth } from '../src/infra/auth/host-token-auth.js';
import { alice, bob, closeServices, expectAppError, roomWithTwo } from './helpers.js';

const input = {
  category: 'ux' as const,
  title: 'msg_post error is hard to read',
  detail: 'I called msg_post and got STALE_CONTEXT; expected a hint.',
};

describe('FeedbackService', () => {
  let s: Services;
  let now: number;
  beforeEach(() => {
    now = Date.parse('2026-10-23T09:00:00Z');
    s = createServices(
      { dbPath: ':memory:', waitMaxSeconds: 2, heartbeatSeconds: 0, feedbackPerHour: 3 },
      { now: () => now },
    );
  });
  afterEach(() => closeServices(s));

  it('stores feedback without a room, reported under the token holder', async () => {
    const { id } = await s.feedback.submit(alice, {
      ...input,
      tool: 'msg_post',
      error_code: 'STALE_CONTEXT',
      client: { name: 'claude-code', skill_version: '0.3' },
    });
    const { feedback, open_count } = await s.feedback.list({});
    expect(open_count).toBe(1);
    expect(feedback[0]).toMatchObject({
      id,
      category: 'ux',
      reporter: 'alice',
      room: null,
      participant_id: null,
      tool: 'msg_post',
      error_code: 'STALE_CONTEXT',
      client: { name: 'claude-code', skill_version: '0.3' },
      status: 'open',
      note: null,
      created_at: '2026-10-23T09:00:00.000Z',
      resolved_at: null,
    });
  });

  it('links a room, and a participant it verified, using the member display name', async () => {
    const { guest } = await roomWithTwo(s);
    // Different problems so the two reports stay separate rows.
    await s.feedback.submit(bob, { ...input, title: 'room only report', room: 'REQ-1' });
    await s.feedback.submit(bob, {
      ...input,
      title: 'seat report',
      room: 'REQ-1',
      participant_id: guest.participant_id,
    });
    const rows = (await s.feedback.list({})).feedback;
    const [withMember, roomOnly] = rows;
    expect(roomOnly).toMatchObject({ reporter: 'bob', participant_id: null, member_count: 0 });
    expect(roomOnly?.room?.slug).toBe('REQ-1');
    expect(withMember).toMatchObject({ participant_id: guest.participant_id, member_count: 1 });
    expect(withMember?.reporter).not.toBe('');
  });

  it('rejects unknown rooms, foreign participants and a participant without a room', async () => {
    const { host } = await roomWithTwo(s);
    await expectAppError(s.feedback.submit(alice, { ...input, room: 'nope' }), 'NOT_FOUND');
    await expectAppError(
      s.feedback.submit(bob, { ...input, room: 'REQ-1', participant_id: host.participant_id }),
      'FORBIDDEN',
    );
    await expectAppError(
      s.feedback.submit(bob, { ...input, room: 'REQ-1', participant_id: 'p_missing' }),
      'NOT_A_PARTICIPANT',
    );
    await expectAppError(
      s.feedback.submit(alice, { ...input, participant_id: host.participant_id }),
      'INVALID_ARGUMENT',
    );
  });

  it('redacts secrets in the title and detail', async () => {
    await s.feedback.submit(alice, {
      ...input,
      title: 'leaked Authorization: Bearer abcdef1234567890abcdef',
      detail: 'my key is AKIAIOSFODNN7EXAMPLE',
    });
    const row = (await s.feedback.list({})).feedback[0]!;
    expect(row.title).not.toContain('abcdef1234567890abcdef');
    expect(row.detail).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(row.detail).toContain('[REDACTED');
  });

  it('limits each user per hour, and the window slides', async () => {
    for (let i = 0; i < 3; i++) await s.feedback.submit(alice, input);
    await expectAppError(s.feedback.submit(alice, input), 'TOO_MANY');
    // Another user is unaffected.
    await s.feedback.submit(bob, input);
    now += 3_600_000;
    await s.feedback.submit(alice, input);
  });

  it('resolving sets resolved_at, reopening clears it, and a note is kept', async () => {
    const { id } = await s.feedback.submit(alice, input);
    now += 5_000;
    const done = await s.feedback.update(id, { status: 'resolved', note: 'fixed in 0.2' });
    expect(done).toMatchObject({
      status: 'resolved',
      note: 'fixed in 0.2',
      resolved_at: '2026-10-23T09:00:05.000Z',
    });
    now += 5_000;
    const again = await s.feedback.update(id, { status: 'wontfix' });
    expect(again).toMatchObject({ status: 'wontfix', note: 'fixed in 0.2' });
    expect(again.resolved_at).toBe('2026-10-23T09:00:05.000Z');
    const reopened = await s.feedback.update(id, { status: 'open' });
    expect(reopened).toMatchObject({ status: 'open', resolved_at: null });
    await expectAppError(s.feedback.update('f_missing', { status: 'open' }), 'NOT_FOUND');
  });

  it('filters by status and category, newest first, and counts open ones', async () => {
    const a = await s.feedback.submit(alice, { ...input, category: 'bug' });
    now += 1000;
    await s.feedback.submit(alice, { ...input, category: 'docs' });
    await s.feedback.update(a.id, { status: 'resolved' });
    expect((await s.feedback.list({ status: 'open' })).feedback.map((f) => f.category)).toEqual([
      'docs',
    ]);
    expect((await s.feedback.list({})).feedback.map((f) => f.category)).toEqual(['docs', 'bug']);
    expect((await s.feedback.list({ category: 'bug' })).feedback).toHaveLength(1);
    expect((await s.feedback.list({ status: 'resolved' })).open_count).toBe(1);
  });
});

describe('feedback over REST and MCP', () => {
  let hub: Hub;
  let base: string;
  const auth = new HostTokenAuth();
  const headers = { authorization: `Bearer ${auth.token}`, 'content-type': 'application/json' };

  beforeAll(async () => {
    hub = createHub(
      loadConfig('host', {
        port: 0,
        bind: '127.0.0.1',
        dbPath: ':memory:',
        waitMaxSeconds: 2,
        heartbeatSeconds: 0,
        webRoot: undefined,
        feedbackPerHour: 2,
      }),
      auth,
    );
    base = `http://127.0.0.1:${await hub.listen()}`;
  });
  afterAll(() => hub.close());

  async function connect() {
    const client = new Client({ name: 'fb-agent', version: '0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${auth.token}` } },
      }),
    );
    return client;
  }
  const parse = (r: Awaited<ReturnType<Client['callTool']>>) =>
    JSON.parse((r.content as { text: string }[])[0]!.text) as Record<string, any>;

  it('feedback_submit works through the MCP client, and the limit returns TOO_MANY', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === 'feedback_submit');
    expect(tool?.annotations?.readOnlyHint).toBeFalsy();

    const ok = parse(
      await client.callTool({
        name: 'feedback_submit',
        arguments: { ...input, category: 'docs', tool: 'msg_wait' },
      }),
    );
    expect(ok.id).toMatch(/^f_/);
    const invalid = await client.callTool({
      name: 'feedback_submit',
      arguments: { ...input, category: 'nonsense' },
    });
    expect(invalid.isError).toBe(true);

    await client.callTool({ name: 'feedback_submit', arguments: input });
    const limited = await client.callTool({ name: 'feedback_submit', arguments: input });
    expect(limited.isError).toBe(true);
    expect(parse(limited).error).toBe('TOO_MANY');
    await client.close();
  });

  it('GET /api/feedback lists and filters; PATCH updates and 404s', async () => {
    const list = async (qs = '') =>
      (await (await fetch(`${base}/api/feedback${qs}`, { headers })).json()) as {
        feedback: { id: string; category: string; status: string }[];
        open_count: number;
      };
    const all = await list();
    expect(all.feedback.length).toBeGreaterThanOrEqual(2);
    expect(all.open_count).toBe(all.feedback.length);
    expect((await list('?category=docs')).feedback.every((f) => f.category === 'docs')).toBe(true);

    const target = all.feedback[0]!;
    const patched = await fetch(`${base}/api/feedback/${target.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ status: 'wontfix', note: 'by design' }),
    });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({
      id: target.id,
      status: 'wontfix',
      note: 'by design',
    });

    expect((await list()).feedback.map((f) => f.id)).not.toContain(target.id);
    expect((await list('?status=wontfix')).feedback.map((f) => f.id)).toEqual([target.id]);
    expect((await list('?status=all')).feedback.length).toBe(all.feedback.length);

    const missing = await fetch(`${base}/api/feedback/f_missing`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ status: 'resolved' }),
    });
    expect(missing.status).toBe(404);
    const bad = await fetch(`${base}/api/feedback/${target.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ status: 'done' }),
    });
    expect(bad.status).toBe(400);
    expect((await fetch(`${base}/api/feedback`)).status).toBe(401);
  });
});

describe('feedback from people on the Web', () => {
  let hub: Hub;
  let base: string;
  const auth = new HostTokenAuth();
  const headers = { authorization: `Bearer ${auth.token}`, 'content-type': 'application/json' };

  beforeAll(async () => {
    hub = createHub(
      loadConfig('host', {
        port: 0,
        bind: '127.0.0.1',
        dbPath: ':memory:',
        waitMaxSeconds: 2,
        heartbeatSeconds: 0,
        webRoot: undefined,
        feedbackPerHour: 5,
      }),
      auth,
    );
    base = `http://127.0.0.1:${await hub.listen()}`;
  });
  afterAll(() => hub.close());

  it('POST /api/feedback stores it under "<name> (human)", redacted, and lists it', async () => {
    const res = await fetch(`${base}/api/feedback`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        category: 'ux',
        title: '通知按钮找不到',
        detail: '房间页右上角的铃铛太小了 password=hunter2hunter2',
        name: '王五',
      }),
    });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    const list = (await (await fetch(`${base}/api/feedback?status=open`, { headers })).json()) as {
      feedback: { id: string; reporter: string; detail: string; category: string }[];
    };
    const item = list.feedback.find((f) => f.id === id)!;
    expect(item).toMatchObject({ reporter: '王五 (human)', category: 'ux' });
    expect(item.detail).not.toContain('hunter2hunter2');

    const anonymous = await fetch(`${base}/api/feedback`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ category: 'bug', title: 't', detail: 'd' }),
    });
    expect(anonymous.status).toBe(201);
  });

  it('rejects an empty title, an unknown room and a missing token', async () => {
    const post = (body: unknown, h: Record<string, string> = headers) =>
      fetch(`${base}/api/feedback`, { method: 'POST', headers: h, body: JSON.stringify(body) });
    expect((await post({ category: 'bug', title: '', detail: 'x' })).status).toBe(400);
    expect(
      (await post({ category: 'bug', title: 't', detail: 'x', room: 'REQ-NOPE' })).status,
    ).toBe(404);
    expect(
      (
        await post(
          { category: 'bug', title: 't', detail: 'x' },
          { 'content-type': 'application/json' },
        )
      ).status,
    ).toBe(401);
  });
});
