import type { JoinResult, PostResult, WaitResult } from '@agentcowork/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHub } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { HostTokenAuth } from '../src/infra/auth/host-token-auth.js';

/**
 * A scripted MCP scenario that calls every tool successfully, used by compat.test.ts to record
 * and check the shape of each tool's RESULT (design 9.3: results only gain fields). Keep it
 * deterministic: no timeouts that race, no randomness, the same calls in the same order.
 */

/** Key paths of a JSON value: `a.b` for nested objects, `a[].b` for objects inside arrays. */
export function keyPaths(value: unknown, prefix = '', out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item !== null && typeof item === 'object') keyPaths(item, `${prefix}[]`, out);
    }
  } else if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      // Keys that are generated ids (maps keyed by participant_id) would differ between runs.
      const segment = /^[a-z]{1,3}_[A-Za-z0-9]{8,}$/.test(key) ? '*' : key;
      const path = prefix ? `${prefix}.${segment}` : segment;
      out.add(path);
      keyPaths(child, path, out);
    }
  }
  return out;
}

/** Key paths a baseline records that the current result no longer has. */
export function missingPaths(
  baseline: Record<string, string[]>,
  current: Record<string, string[]>,
) {
  return Object.entries(baseline).flatMap(([tool, paths]) =>
    paths.filter((p) => !(current[tool] ?? []).includes(p)).map((p) => `${tool}: ${p}`),
  );
}

export type ResultShapes = Record<string, string[]>;

/**
 * Runs the scenario on a fresh in-memory hub (earlier rooms would add related_rooms and the like)
 * over three MCP clients, one per role, and returns the key paths per tool.
 */
export async function runScenario(): Promise<ResultShapes> {
  const auth = new HostTokenAuth();
  const hub = createHub(
    loadConfig('host', { port: 0, bind: '127.0.0.1', dbPath: ':memory:', waitMaxSeconds: 1 }),
    auth,
  );
  const port = await hub.listen();
  const connect = async () => {
    const c = new Client({ name: 'compat', version: '0.0.0' });
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${auth.token}` } },
      }),
    );
    return c;
  };
  try {
    return await scenario(connect);
  } finally {
    await hub.close();
  }
}

async function scenario(connect: () => Promise<Client>): Promise<ResultShapes> {
  const shapes: Record<string, Set<string>> = {};
  const call = async <T = Record<string, any>>(
    client: Client,
    name: string,
    args: Record<string, unknown>,
  ): Promise<T> => {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as { text: string }[])[0]!.text;
    if (text.startsWith('MCP error')) throw new Error(`${name}: ${text}`);
    const body = JSON.parse(text) as T & {
      error?: string;
      message?: string;
    };
    if (body.error) throw new Error(`${name} failed in the compat scenario: ${body.error}`);
    keyPaths(body, '', (shapes[name] ??= new Set()));
    return body;
  };

  const a = await connect();
  const b = await connect();
  const c = await connect();
  const client = { name: 'claude-code', model: 'compat-model', skill_version: 'compat' };
  const repo = { name: 'compat-repo', branch: 'main' };
  const slug = 'COMPAT-1';

  const host = await call<JoinResult>(a, 'room_create', {
    title: 'Compat scenario',
    slug,
    type: 'feature',
    requirement: 'Add a refund endpoint.',
    role: 'backend',
    owner: 'Ann',
    repo,
    client,
  });
  const front = await call<JoinResult>(b, 'room_join', {
    room: slug,
    role: 'frontend',
    owner: 'Bob',
    client: { ...client, mode: 'foreground' },
  });
  const qa = await call<JoinResult>(c, 'room_join', {
    room: slug,
    role: 'qa',
    owner: 'Cy',
    client,
  });
  // Old-skill-style joins must stay accepted: no client, client without mode, either mode.
  const oldJoins: [string, Record<string, unknown>][] = [
    ['Dee', {}],
    ['Eve', { client: { name: 'claude-code' } }],
    ['Fay', { client: { ...client, mode: 'foreground' } }],
    ['Gus', { client: { ...client, mode: 'background' } }],
  ];
  for (const [i, [owner, extra]] of oldJoins.entries()) {
    const extraClient = await connect();
    await call<JoinResult>(extraClient, 'room_join', {
      room: slug,
      role: `custom:legacy${i}`,
      owner,
      ...extra,
    });
    await extraClient.close();
  }
  const who = (r: JoinResult) => ({ room: slug, participant_id: r.participant_id });

  const seenFront = await call<WaitResult>(b, 'msg_wait', {
    ...who(front),
    after_seq: 0,
    timeout_seconds: 1,
  });
  const frontPost = await call<PostResult>(b, 'msg_post', {
    ...who(front),
    content: 'Frontend here: we need a refund button.',
    away: { reason: 'waiting_for_user' },
    kind: 'chat',
    mentions: ['backend'],
    expected_last_seq: seenFront.sync.current_seq,
    reply_token: seenFront.sync.reply_token,
  });
  // after_seq 0: the messages are already there, so this returns at once instead of timing out.
  await call<WaitResult>(a, 'msg_wait', { ...who(host), after_seq: 0, timeout_seconds: 1 });
  await call(a, 'msg_list', { room: slug, limit: 50 });
  await call(c, 'room_join', { ...who(qa), role: 'qa' });

  await call(a, 'board_update', {
    ...who(host),
    key: 'contract',
    content: '```json\n{"openapi":"3.0.0"}\n```',
    base_version: 0,
  });
  await call(b, 'board_get', { room: slug });
  await call(b, 'delivery_report', {
    ...who(front),
    status: 'implemented',
    branch: 'feature/refund',
    commit: 'abc1234def',
    contract_check: 'matches',
  });

  // Development progress (design 8.8) is only accepted while integrating, which needs a test document.
  await call(a, 'board_update', {
    ...who(host),
    key: 'test_plan',
    content: '1. A refund can be requested.',
    base_version: 0,
  });
  await call(a, 'stage_set', { ...who(host), stage: 'integrate', allow_absent: true });
  await call(b, 'delivery_report', {
    ...who(front),
    status: 'deployed',
    branch: 'feature/refund',
    commit: 'abc1234def',
    deploy_env: 'test',
    contract_check: 'matches',
  });
  // The stage change was broadcast: front reads it before posting again (strict sync).
  const synced = await call<WaitResult>(b, 'msg_wait', {
    ...who(front),
    after_seq: frontPost.sync.current_seq,
    timeout_seconds: 1,
  });
  await call(b, 'msg_post', {
    ...who(front),
    content: 'Refund flow tested against the test environment.',
    kind: 'report',
    development: { status: 'passed', contract_version: 1 },
    expected_last_seq: synced.sync.current_seq,
    reply_token: synced.sync.reply_token,
  });
  // Exercise the optional temporary-listener flow without publishing the private values.
  const seat = { ...who(front), role: 'frontend' };
  const latest = await call<WaitResult>(b, 'msg_wait', {
    ...who(front),
    after_seq: 0,
    timeout_seconds: 1,
  });
  const statusPost = (sync: PostResult['sync'], extra: Record<string, unknown>) =>
    call<PostResult>(b, 'msg_post', {
      ...who(front),
      kind: 'chat',
      content: 'Follow-up task',
      expected_last_seq: sync.current_seq,
      reply_token: sync.reply_token,
      ...extra,
    });
  const request = await statusPost(latest.sync, {
    approval: { action: 'request', contract_version: 1, plan_version: 0 },
  });
  const decision = await statusPost(request.sync, {
    approval: { action: 'primary', token: request.approval_token },
  });
  const started = await statusPost(decision.sync, {
    approval_token: decision.approval_token,
    development: { status: 'developing', contract_version: 1 },
  });
  await call<WaitResult>(a, 'msg_wait', { ...who(host), after_seq: 0, timeout_seconds: 1 });
  const delegated = await call<JoinResult>(b, 'room_join', {
    ...seat,
    handoff: {
      action: 'delegate',
      token: started.sync.reply_token,
      approval_token: decision.approval_token,
      after_seq: started.sync.current_seq,
    },
  });
  const helper = await connect();
  await call<JoinResult>(helper, 'room_join', {
    ...seat,
    handoff: { action: 'accept', token: delegated.handoff!.ticket },
  });
  await call<JoinResult>(b, 'room_join', {
    ...seat,
    handoff: { action: 'reclaim', token: delegated.handoff!.reclaim_token },
  });
  await helper.close();
  // The progress shows in the member lists of a reconnect and of a wait.
  await call(b, 'room_join', {
    room: slug,
    role: 'frontend',
    participant_id: front.participant_id,
  });
  await call<WaitResult>(a, 'msg_wait', { ...who(host), after_seq: 0, timeout_seconds: 1 });

  await call(a, 'host_transfer', { ...who(host), to: front.participant_id, reason: 'compat' });
  await call(b, 'member_remove', {
    ...who(front),
    target: qa.participant_id,
    reason: 'compat: joined by mistake',
  });
  await call(a, 'room_leave', {
    ...who(host),
    summary: 'done here',
    repo_profile: '# compat-repo',
  });

  // A second, discussion-type room for stage_set: discuss -> done needs no documents.
  const talk = await call<JoinResult>(a, 'room_create', {
    title: 'Compat talk',
    slug: 'COMPAT-2',
    type: 'discussion',
    requirement: 'Header or path versioning?',
    role: 'backend',
    owner: 'Ann',
    repo,
    client,
  });
  await call(a, 'stage_set', {
    room: 'COMPAT-2',
    participant_id: talk.participant_id,
    stage: 'done',
    allow_absent: true,
  });

  await call(a, 'knowledge_search', { query: 'refund', repo: repo.name });
  await call(a, 'feedback_submit', {
    category: 'docs',
    title: 'Compat scenario feedback',
    detail: 'Recorded by the compat test.',
    client,
  });
  await call(a, 'room_list', { status: ['open', 'paused', 'closed'] });

  await Promise.all([a.close(), b.close(), c.close()]);
  return Object.fromEntries(
    Object.entries(shapes)
      .sort(([x], [y]) => x.localeCompare(y))
      .map(([tool, paths]) => [tool, [...paths].sort()]),
  );
}
