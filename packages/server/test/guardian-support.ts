import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JoinResult, MessageView } from '@agentcowork/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { expect, vi } from 'vitest';
import { createHub, type Hub } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { HostTokenAuth } from '../src/infra/auth/host-token-auth.js';

/** Shared helpers of the guardian handoff tests (design 12.5), over real MCP SDK clients. */

export const TOKEN = 'acw_host_guardian_handoff_token';
export const LONG = { timeout: 600_000 };
export type Json = Record<string, any>;
export const dirs: string[] = [];
export const cleanups: (() => Promise<unknown>)[] = [];
let n = 0;

export async function cleanup() {
  vi.useRealTimers();
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const until = async (cond: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 300 && !(await cond()); i++) await sleep(10);
  expect(await cond()).toBe(true);
};

export async function startHub(dbPath = ':memory:', port = 0) {
  const hub: Hub = createHub(
    loadConfig('host', {
      port,
      bind: '127.0.0.1',
      dbPath,
      token: TOKEN,
      waitMaxSeconds: 30,
      heartbeatSeconds: 0,
      drainSeconds: 1,
      webRoot: undefined,
    }),
    new HostTokenAuth(TOKEN),
  );
  const bound = await hub.listen();
  cleanups.push(() => hub.close());
  return { hub, port: bound, base: `http://127.0.0.1:${bound}` };
}

export async function connect(base: string): Promise<Client> {
  const client = new Client({ name: 'guardian-test', version: '0.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
    }),
  );
  cleanups.push(() => client.close());
  return client;
}

export async function call(client: Client, name: string, args: Json, opts?: { timeout: number }) {
  const res = await client.callTool({ name, arguments: args }, undefined, opts);
  const text = (res.content as { text: string }[])[0]!.text;
  const body = JSON.parse(text) as Json;
  // Assert the actual SDK fencing before comparing the contents to the fixture.
  for (const m of body.messages ?? []) {
    const match =
      /^<room-content nonce="([a-z2-7]+)" seq="(\d+)">\n([\s\S]*)\n<\/room-content nonce="\1">$/.exec(
        m.content,
      );
    expect(Number(match?.[2])).toBe(m.seq);
    m.content = match![3];
  }
  return body;
}

/** A foreground member: its client, its seat and the sync it holds. */
export class Agent {
  approvalToken?: string;
  async approve(version: number, plan = 0, mode = 'primary') {
    const request = await this.post('Waiting for my local user', {
      approval: { action: 'request', contract_version: version, plan_version: plan },
    });
    expect(request.error).toBeUndefined();
    const choice = await this.post('Local choice received', {
      approval: { action: mode, token: request.approval_token },
    });
    expect(choice.error).toBeUndefined();
    this.approvalToken = choice.approval_token;
  }
  start(version: number) {
    return this.post('Starting work', {
      approval_token: this.approvalToken,
      development: { status: 'developing', ...(version ? { contract_version: version } : {}) },
    });
  }
  constructor(
    readonly client: Client,
    readonly slug: string,
    readonly id: string,
    readonly role: string,
    public sync: { current_seq: number; reply_token: string },
  ) {}
  private get ref() {
    return { room: this.slug, participant_id: this.id };
  }
  async wait(args: Json = {}) {
    const res = await call(this.client, 'msg_wait', {
      ...this.ref,
      after_seq: this.sync.current_seq,
      timeout_seconds: 1,
      ...args,
    });
    if (res.sync) this.sync = res.sync;
    return res;
  }
  async post(content: string, extra: Json = {}) {
    const res = await call(this.client, 'msg_post', {
      ...this.ref,
      content,
      kind: 'chat',
      expected_last_seq: this.sync.current_seq,
      reply_token: this.sync.reply_token,
      ...extra,
    });
    if (res.sync) this.sync = res.sync;
    return res;
  }
  tool(name: string, args: Json) {
    return call(this.client, name, { ...this.ref, ...args });
  }
  async handoff(h: Json, client = this.client) {
    const result = await call(client, 'room_join', {
      room: this.slug,
      role: this.role,
      owner: this.role,
      participant_id: this.id,
      handoff: h,
    });
    if (h.action === 'reclaim' && result.sync && this.client === client) this.sync = result.sync;
    return result;
  }
  /** Delegate with the latest sync, as a main session does after reporting progress. */
  delegate() {
    return this.handoff({
      action: 'delegate',
      approval_token: this.approvalToken,
      token: this.sync.reply_token,
      after_seq: this.sync.current_seq,
    });
  }
}

/** What a guardian holds; it always carries the top-level guard_token. */
export class Guard {
  sync?: { current_seq: number; reply_token: string };
  constructor(
    readonly seat: Agent,
    readonly client: Client,
    readonly token: string,
    public after: number,
  ) {}
  async wait(args: Json = {}, opts?: { timeout: number }) {
    const res = await call(
      this.client,
      'msg_wait',
      {
        room: this.seat.slug,
        participant_id: this.seat.id,
        guard_token: this.token,
        after_seq: this.after,
        timeout_seconds: 5,
        ...args,
      },
      opts,
    );
    if (res.sync) {
      this.sync = res.sync;
      this.after = res.sync.current_seq;
    }
    return res;
  }
  post(content: string, extra: Json = {}, tool = 'msg_post') {
    return call(this.client, tool, {
      room: this.seat.slug,
      participant_id: this.seat.id,
      guard_token: this.token,
      content,
      kind: 'chat',
      expected_last_seq: this.sync?.current_seq ?? 0,
      reply_token: this.sync?.reply_token ?? 'none',
      ...extra,
    });
  }
}

export const GOOD = '```json\n{"openapi":"3.0.0"}\n```';

/** Host backend plus a foreground frontend seat that already reported development progress. */
export async function scenario(base: string, type: 'feature' | 'bug' = 'feature', approved = true) {
  const slug = `GRD-${++n}`;
  const bc = await connect(base);
  const fc = await connect(base);
  const client = { name: 'test-agent', mode: 'foreground' };
  const created = (await call(bc, 'room_create', {
    title: slug,
    slug,
    type,
    role: 'backend',
    owner: 'backend',
    client,
  })) as JoinResult & Json;
  const be = new Agent(bc, slug, created.participant_id, 'backend', created.sync);
  if (type === 'feature')
    await be.tool('board_update', { key: 'contract', content: GOOD, base_version: 0 });
  await be.tool('board_update', { key: 'test_plan', content: '1. works', base_version: 0 });
  expect(
    (await be.tool('stage_set', { stage: type === 'feature' ? 'integrate' : 'fix' })).error,
  ).toBeUndefined();
  await be.wait({ after_seq: 0 });
  const joined = (await call(fc, 'room_join', {
    room: slug,
    role: 'frontend',
    owner: 'frontend',
    client,
  })) as JoinResult & Json;
  const fe = new Agent(fc, slug, joined.participant_id, 'frontend', joined.sync);
  await fe.wait({ after_seq: 0 });
  if (approved) {
    const version = type === 'feature' ? 1 : 0;
    await fe.approve(version);
    expect((await fe.start(version)).error).toBeUndefined();
    await be.wait({ after_seq: 0 });
  }
  return { slug, be, fe, bc, fc };
}

export const api = async (base: string, path: string) =>
  (await fetch(`${base}/api${path}`, { headers: { authorization: `Bearer ${TOKEN}` } })).text();
export const memberView = async (base: string, a: Agent) =>
  (JSON.parse(await api(base, `/rooms/${a.slug}`)) as { members: Json[] }).members.find(
    (m) => m.participant_id === a.id,
  )!;
export const msgs = async (hub: Hub, slug: string): Promise<MessageView[]> =>
  (await hub.services.messages.list({ room: slug, limit: 500 })).messages;
export const reconnects = async (hub: Hub, slug: string) =>
  (await msgs(hub, slug)).filter(
    (m) => m.sender_type === 'system' && /reconnected|rejoined/.test(m.content),
  ).length;

/** Everything a forbidden call must leave untouched. */
export async function snapshot(hub: Hub, a: Agent) {
  const repo = hub.services.repo;
  const room = (await repo.findRoom(a.slug))!;
  const all = await repo.listParticipants(room.id);
  return {
    stage: room.stage,
    host: room.hostParticipantId,
    board: (await repo.listBoard(room.id)).map((s) => [s.key, s.version]),
    members: all.map((p) => [p.id, p.leftAt, JSON.stringify(p.development)]),
    messages: (await msgs(hub, a.slug)).length,
  };
}

export const guardToken = (accepted: Json): string =>
  accepted.guard_token ?? accepted.handoff?.guard_token;
export const isReleased = (res: Json) =>
  res.error === 'FORBIDDEN' && res.guard_released === true && res.sync === undefined;

/** delegate, accept on a fresh client, and wait until the guardian really listens. */
export async function startGuarding(base: string, fe: Agent) {
  const d = await fe.delegate();
  expect(d.error).toBeUndefined();
  const gc = await connect(base);
  const accepted = await fe.handoff({ action: 'accept', token: d.handoff.ticket }, gc);
  expect(accepted.error).toBeUndefined();
  const guard = new Guard(fe, gc, guardToken(accepted), d.handoff.since_seq);
  return { d, guard };
}
export const listening = async (fe: Agent, d: Json) =>
  (await fe.handoff({ action: 'status', token: d.handoff.reclaim_token })).handoff.listening ===
  true;

export function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agentcowork-guardian-'));
  dirs.push(dir);
  return join(dir, 'host.db');
}
