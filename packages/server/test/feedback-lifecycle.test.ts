import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHub, createServices, type Hub, type Services } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { HostTokenAuth } from '../src/infra/auth/host-token-auth.js';
import { compareSemver, parseSemver, reopensOn } from '../src/services/feedback-state.js';
import { HUB_VERSION } from '../src/version.js';
import { alice, bob, closeServices, expectAppError } from './helpers.js';

const input = {
  category: 'bug' as const,
  title: 'board text was redacted by mistake',
  detail: 'The conclusion board lost a paragraph after posting.',
};

/** A fix release the running hub is below, at, or above. */
const NEXT = '999.0.0';

describe('semver helpers', () => {
  it('compares major.minor.patch and ignores suffixes', () => {
    expect(parseSemver('0.15.0-rc.1')).toEqual([0, 15, 0]);
    expect(parseSemver('unknown')).toBeNull();
    expect(compareSemver('0.15.0', '0.14.9')).toBeGreaterThan(0);
    expect(compareSemver('0.15.0-beta', '0.15.0')).toBe(0);
    expect(compareSemver('1.0.0', '0.99.99')).toBeGreaterThan(0);
    expect(compareSemver('unknown', '0.1.0')).toBeNull();
  });

  it('decides reopening per status', () => {
    expect(reopensOn('open', null, '0.1.0')).toBe(false);
    expect(reopensOn('resolved', null, 'unknown')).toBe(true);
    expect(reopensOn('wontfix', null, '9.9.9')).toBe(false);
    expect(reopensOn('fixed', null, 'unknown')).toBe(true);
    expect(reopensOn('fixed', '0.15.0', 'unknown')).toBe(false);
    expect(reopensOn('fixed', '0.15.0', '0.14.0')).toBe(false);
    expect(reopensOn('fixed', '0.15.0', '0.15.0')).toBe(true);
    expect(reopensOn('fixed', '0.15.0', '0.16.1')).toBe(true);
  });
});

describe('feedback fixed state and data impact', () => {
  let s: Services;
  beforeEach(() => {
    s = createServices({
      dbPath: ':memory:',
      waitMaxSeconds: 2,
      heartbeatSeconds: 0,
      feedbackPerHour: 100,
    });
  });
  afterEach(() => closeServices(s));

  const only = async () => (await s.feedback.list({ status: undefined })).feedback[0]!;

  it('keeps data_affected once any event reported it', async () => {
    await s.feedback.submit(alice, { ...input, data_affected: false });
    expect((await only()).data_affected).toBe(false);
    await s.feedback.submit(bob, { ...input, data_affected: true });
    expect((await only()).data_affected).toBe(true);
    await s.feedback.submit(alice, { ...input, data_affected: false });
    await s.feedback.submit(alice, input);
    const row = await only();
    expect(row.data_affected).toBe(true);
    expect(row.occurrences).toBe(4);
  });

  it('data_affected is independent of recovered', async () => {
    await s.feedback.submit(alice, { ...input, recovered: true, data_affected: true });
    const row = await only();
    expect(row.data_affected).toBe(true);
    expect(row.events?.[0]?.recovered).toBe(true);
  });

  it('a fixed problem is not reopened by events from an older hub', async () => {
    const { id } = await s.feedback.submit(alice, input);
    const fixed = await s.feedback.update(id, { status: 'fixed', fixed_in: NEXT });
    expect(fixed).toMatchObject({ status: 'fixed', fixed_in: NEXT });
    expect(fixed.resolved_at).not.toBeNull();

    await s.feedback.submit(bob, input);
    const row = await only();
    expect(row).toMatchObject({ status: 'fixed', regression: false, occurrences: 2 });
    expect(new Date(row.last_seen_at!).getTime()).toBeGreaterThanOrEqual(
      new Date(fixed.resolved_at!).getTime(),
    );
    expect((await s.feedback.list({})).open_count).toBe(0);
  });

  it('reopens a fixed problem from the fix release or later, as a regression', async () => {
    for (const fixedIn of [HUB_VERSION, '0.0.1']) {
      const { id } = await s.feedback.submit(alice, { ...input, title: `t ${fixedIn}` });
      await s.feedback.update(id, { status: 'fixed', fixed_in: fixedIn });
      await s.feedback.submit(bob, { ...input, title: `t ${fixedIn}` });
      const row = (await s.feedback.list({ status: 'open' })).feedback.find((f) => f.id === id)!;
      expect(row).toMatchObject({ status: 'open', regression: true, resolved_at: null });
      expect(row.fixed_in).toBe(fixedIn);
    }
  });

  it('reopens a fixed problem without fixed_in on any event', async () => {
    const { id } = await s.feedback.submit(alice, input);
    const fixed = await s.feedback.update(id, { status: 'fixed' });
    expect(fixed.fixed_in).toBeNull();
    await s.feedback.submit(alice, input);
    expect(await only()).toMatchObject({ status: 'open', regression: true });
  });

  it('still reopens resolved and never reopens wontfix', async () => {
    const a = await s.feedback.submit(alice, input);
    await s.feedback.update(a.id, { status: 'resolved' });
    await s.feedback.submit(alice, input);
    expect(await only()).toMatchObject({ status: 'open', regression: true });

    await s.feedback.update(a.id, { status: 'wontfix' });
    await s.feedback.submit(alice, input);
    expect(await only()).toMatchObject({ status: 'wontfix', regression: false, occurrences: 3 });
  });

  it('keeps fixed_in across later status changes and validates its format', async () => {
    const { id } = await s.feedback.submit(alice, input);
    await expectAppError(
      s.feedback.update(id, { status: 'fixed', fixed_in: 'v1' }),
      'INVALID_ARGUMENT',
    );
    await s.feedback.update(id, { status: 'fixed', fixed_in: '0.15.0' });
    expect((await s.feedback.update(id, { status: 'resolved' })).fixed_in).toBe('0.15.0');
    expect((await s.feedback.update(id, { status: 'open' })).fixed_in).toBe('0.15.0');
    expect((await s.feedback.list({ status: 'fixed' })).feedback).toHaveLength(0);
  });
});

describe('feedback fixed state over REST and MCP', () => {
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
        feedbackPerHour: 50,
      }),
      auth,
    );
    base = `http://127.0.0.1:${await hub.listen()}`;
  });
  afterAll(() => hub.close());

  const list = async (qs: string) =>
    (await (await fetch(`${base}/api/feedback${qs}`, { headers })).json()) as {
      feedback: { id: string; status: string; fixed_in: string | null; data_affected: boolean }[];
      open_count: number;
    };

  it('feedback_submit takes data_affected through a real MCP client', async () => {
    const client = new Client({ name: 'fb-agent', version: '0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${auth.token}` } },
      }),
    );
    const tool = (await client.listTools()).tools.find((t) => t.name === 'feedback_submit');
    expect(JSON.stringify(tool?.inputSchema)).toContain('data_affected');
    const res = await client.callTool({
      name: 'feedback_submit',
      arguments: { ...input, recovered: true, data_affected: true },
    });
    const { id } = JSON.parse((res.content as { text: string }[])[0]!.text) as { id: string };
    await client.close();

    const row = (await list('?status=open')).feedback.find((f) => f.id === id)!;
    expect(row.data_affected).toBe(true);
  });

  it('PATCH accepts fixed with fixed_in, validates it, and ?status=fixed filters', async () => {
    const [target] = (await list('?status=open')).feedback;
    const patch = (body: object) =>
      fetch(`${base}/api/feedback/${target!.id}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify(body),
      });
    expect((await patch({ status: 'fixed', fixed_in: '0.15' })).status).toBe(400);
    expect((await patch({ status: 'fixed', fixed_in: 'latest' })).status).toBe(400);
    const ok = await patch({ status: 'fixed', fixed_in: '0.15.0', note: 'redaction narrowed' });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ status: 'fixed', fixed_in: '0.15.0' });

    const fixed = await list('?status=fixed');
    expect(fixed.feedback.map((f) => f.id)).toEqual([target!.id]);
    expect((await list('?status=open')).feedback.map((f) => f.id)).not.toContain(target!.id);
    expect((await list('?status=open')).open_count).toBe(
      (await list('?status=open')).feedback.length,
    );

    // Old clients: a plain status change without fixed_in still works.
    expect((await patch({ status: 'resolved' })).status).toBe(200);
  });
});
