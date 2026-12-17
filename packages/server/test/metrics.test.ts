import type { JoinResult } from '@agentcowork/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHub, type Hub } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { BootstrapTokenAuth } from '../src/infra/auth/host-token-auth.js';
import { DURATION_BUCKETS, Metrics } from '../src/infra/metrics.js';

describe('metrics registry exposition', () => {
  it('renders counters, histograms and gauges in Prometheus text format', async () => {
    const m = new Metrics();
    const c = m.counter('t_calls_total', 'Calls.');
    c.inc({ tool: 'a', outcome: 'ok' });
    c.inc({ tool: 'a', outcome: 'ok' });
    c.inc({ tool: 'b', outcome: 'say "hi"\n' });
    const h = m.histogram('t_seconds', 'Durations.', [0.1, 1]);
    h.observe(0.05, { tool: 'a' });
    h.observe(0.5, { tool: 'a' });
    h.observe(5, { tool: 'a' });
    m.addCollector(() => [{ name: 't_open', help: 'Open things.', value: 3 }]);
    m.addCollector(() => {
      throw new Error('broken collector is skipped');
    });

    const text = await m.render();
    expect(text).toContain('# TYPE t_calls_total counter');
    expect(text).toContain('t_calls_total{outcome="ok",tool="a"} 2');
    expect(text).toContain('t_calls_total{outcome="say \\"hi\\"\\n",tool="b"} 1');
    expect(text).toContain('# TYPE t_seconds histogram');
    expect(text).toContain('t_seconds_bucket{tool="a",le="0.1"} 1');
    expect(text).toContain('t_seconds_bucket{tool="a",le="1"} 2');
    expect(text).toContain('t_seconds_bucket{tool="a",le="+Inf"} 3');
    expect(text).toContain('t_seconds_sum{tool="a"} 5.55');
    expect(text).toContain('t_seconds_count{tool="a"} 3');
    expect(text).toContain('# TYPE t_open gauge\nt_open 3');
    expect(text.endsWith('\n')).toBe(true);
  });

  it('has buckets from 50 ms to the longest wait', () => {
    expect(DURATION_BUCKETS[0]).toBe(0.05);
    expect(DURATION_BUCKETS.at(-1)).toBe(300);
  });
});

describe('GET /metrics', () => {
  let hub: Hub;
  let base: string;
  const auth = new BootstrapTokenAuth('main-token');

  beforeAll(async () => {
    hub = createHub(
      loadConfig('server', {
        port: 0,
        bind: '127.0.0.1',
        dbPath: ':memory:',
        waitMaxSeconds: 1,
        heartbeatSeconds: 0,
        token: 'main-token',
      }),
      auth,
    );
    base = `http://127.0.0.1:${await hub.listen()}`;
  });
  afterAll(() => hub.close());

  const scrape = (token?: string) =>
    fetch(`${base}/metrics`, token ? { headers: { authorization: `Bearer ${token}` } } : {});

  it('is authenticated like /api', async () => {
    expect((await scrape()).status).toBe(401);
    expect((await scrape('wrong')).status).toBe(401);
    const ok = await scrape('main-token');
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toContain('text/plain');
  });

  it('counts MCP tool calls by outcome and shows live gauges', async () => {
    const client = new Client({ name: 'metrics-agent', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { authorization: 'Bearer main-token' } },
      }),
    );
    const call = async (name: string, args: Record<string, unknown>) =>
      JSON.parse(
        ((await client.callTool({ name, arguments: args })).content as { text: string }[])[0]!.text,
      ) as Record<string, unknown>;

    const joined = (await call('room_create', {
      title: 'Metrics',
      role: 'backend',
    })) as unknown as JoinResult;
    await call('room_list', {});
    await call('msg_list', { room: 'NO-SUCH-ROOM' });
    await call('msg_wait', {
      room: joined.room.slug,
      participant_id: joined.participant_id,
      after_seq: 999_999,
      timeout_seconds: 1,
    });
    await call('msg_post', {
      room: joined.room.slug,
      participant_id: joined.participant_id,
      content: 'hello',
      kind: 'chat',
      expected_last_seq: joined.sync.current_seq,
      reply_token: joined.sync.reply_token,
    });

    const text = await (await scrape('main-token')).text();
    expect(text).toContain('agentcowork_mcp_tool_calls_total{outcome="ok",tool="room_create"} 1');
    expect(text).toContain('agentcowork_mcp_tool_calls_total{outcome="ok",tool="room_list"} 1');
    expect(text).toMatch(/agentcowork_mcp_tool_calls_total\{outcome="[A-Z_]+",tool="msg_list"\} 1/);
    expect(text).toContain('agentcowork_mcp_tool_calls_total{outcome="ok",tool="msg_wait"} 1');
    expect(text).toContain('agentcowork_msg_wait_duration_seconds_count 1');
    // msg_wait never lands in the histogram for the other tools.
    expect(text).not.toContain('agentcowork_mcp_tool_duration_seconds_count{tool="msg_wait"}');
    expect(text).toContain('agentcowork_mcp_tool_duration_seconds_count{tool="room_list"} 1');
    expect(text).toMatch(/agentcowork_messages_posted_total\{sender="agent"\} [1-9]/);
    expect(text).toContain('agentcowork_mcp_sessions_open 1');
    expect(text).toContain('agentcowork_rooms{status="open"} 1');
    expect(text).toContain('agentcowork_participants_online 1');
    expect(text).toContain('agentcowork_msg_wait_pending 0');
    expect(text).toContain('agentcowork_draining 0');
    expect(text).toContain('agentcowork_event_streams_open 0');
    await client.close();
  });
});

describe('GET /metrics with its own token', () => {
  it('accepts the metrics token and not the API token', async () => {
    const hub = createHub(
      loadConfig('server', {
        port: 0,
        bind: '127.0.0.1',
        dbPath: ':memory:',
        token: 'api-token',
        metricsToken: 'scrape-token',
      }),
      new BootstrapTokenAuth('api-token'),
    );
    const base = `http://127.0.0.1:${await hub.listen()}`;
    const get = (t: string) =>
      fetch(`${base}/metrics`, { headers: { authorization: `Bearer ${t}` } });
    expect((await get('scrape-token')).status).toBe(200);
    expect((await get('api-token')).status).toBe(401);
    await hub.close();
  });
});
