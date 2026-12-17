import type { JoinResult, MessageView, WaitResult } from '@agentcowork/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHub, type Hub } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { HostTokenAuth } from '../src/infra/auth/host-token-auth.js';

/** Development progress next to presence (design 8.8), over real MCP clients. */

let hub: Hub;
let baseUrl: string;
const auth = new HostTokenAuth();
const clients: Client[] = [];
let n = 0;

beforeAll(async () => {
  hub = createHub(
    loadConfig('host', {
      port: 0,
      bind: '127.0.0.1',
      dbPath: ':memory:',
      waitMaxSeconds: 5,
      heartbeatSeconds: 0,
    }),
    auth,
  );
  baseUrl = `http://127.0.0.1:${await hub.listen()}`;
});

afterAll(async () => {
  await Promise.all(clients.map((c) => c.close()));
  await hub.close();
});

async function connect(): Promise<Client> {
  const client = new Client({ name: 'test-agent', version: '0.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${auth.token}` } },
    }),
  );
  clients.push(client);
  return client;
}

type Json = Record<string, any>;

async function call<T = Json>(client: Client, name: string, args: Json): Promise<T & Json> {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as { text: string }[])[0]!.text;
  return JSON.parse(text);
}

/** One agent: its client, its seat and the sync it holds (the strict-sync dance of msg_post). */
class Agent {
  sync: { current_seq: number; reply_token: string };
  constructor(
    readonly client: Client,
    readonly slug: string,
    readonly id: string,
    sync: Agent['sync'],
  ) {
    this.sync = sync;
  }
  private get ref() {
    return { room: this.slug, participant_id: this.id };
  }
  async wait(args: Json = {}): Promise<WaitResult & Json> {
    const res = await call<WaitResult>(this.client, 'msg_wait', {
      ...this.ref,
      after_seq: this.sync.current_seq,
      timeout_seconds: 5,
      ...args,
    });
    if (res.sync) this.sync = res.sync;
    return res;
  }
  async post(content: string, extra: Json = {}, sync = this.sync) {
    const res = await call(this.client, 'msg_post', {
      ...this.ref,
      content,
      kind: 'chat',
      expected_last_seq: sync.current_seq,
      reply_token: sync.reply_token,
      ...extra,
    });
    if (res.sync) this.sync = res.sync;
    return res;
  }
  deliver(extra: Json = {}) {
    return call(this.client, 'delivery_report', {
      ...this.ref,
      status: 'deployed',
      branch: 'feature/refund',
      commit: 'abc1234def',
      deploy_env: 'test',
      contract_check: 'matches',
      ...extra,
    });
  }
  board(key: string, content: string, base: number) {
    return call(this.client, 'board_update', { ...this.ref, key, content, base_version: base });
  }
  stage(stage: string) {
    return call(this.client, 'stage_set', { ...this.ref, stage });
  }
  dev(status: string, version?: number, extra: Json = {}) {
    return this.post(`progress: ${status}`, {
      development: { status, ...(version === undefined ? {} : { contract_version: version }) },
      ...extra,
    });
  }
}

const GOOD = '```json\n{"openapi":"3.0.0"}\n```';

async function join(client: Client, slug: string, role: string, extra: Json = {}) {
  const res = await call<JoinResult>(client, 'room_join', {
    room: slug,
    role,
    owner: role,
    ...extra,
  });
  return new Agent(client, slug, res.participant_id, res.sync);
}

/** Feature room: backend host and frontend, a contract v1, a test document, stage integrate. */
async function integrateRoom(type: 'feature' | 'bug' = 'feature') {
  const slug = `DEV-${++n}`;
  const beClient = await connect();
  const feClient = await connect();
  const created = await call<JoinResult>(beClient, 'room_create', {
    title: slug,
    slug,
    type,
    role: 'backend',
    owner: 'ann',
  });
  // Existing v1 rooms must retain pre-confirmation reporting, including after upgrades.
  await hub.services.repo.updateRoom(created.room.id, { settings: { protocol: 1 } });
  const be = new Agent(beClient, slug, created.participant_id, created.sync);
  const fe = await join(feClient, slug, 'frontend');
  if (type === 'feature') {
    expect((await be.board('contract', GOOD, 0)).version).toBe(1);
    await be.board('test_plan', '1. refund works', 0);
    expect((await be.stage('integrate')).error).toBeUndefined();
  } else {
    await be.board('test_plan', '1. refund works', 0);
    expect((await be.stage('fix')).error).toBeUndefined();
  }
  await be.wait({ after_seq: 0 });
  await be.post('Host report: the backend is ready to be tested.');
  await fe.wait({ after_seq: 0 });
  return { slug, be, fe };
}

const roomId = async (slug: string) => (await hub.services.repo.findRoom(slug))!.id;
const messages = async (slug: string): Promise<MessageView[]> =>
  (await hub.services.messages.list({ room: slug, limit: 200 })).messages;
const stored = async (a: Agent) => (await hub.services.repo.findParticipant(a.id))!.development;
const view = async (slug: string, a: Agent) => {
  const res = await fetch(`${baseUrl}/api/rooms/${slug}`, {
    headers: { authorization: `Bearer ${auth.token}` },
  });
  const body = (await res.json()) as { members: Json[] };
  return body.members.find((m) => m.participant_id === a.id)!;
};
const until = async (cond: () => boolean) => {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(cond()).toBe(true);
};

describe('development progress with two real clients', () => {
  it('records progress, notices a contract change once, keeps the seat and listens by mention', async () => {
    const { slug, be, fe } = await integrateRoom();

    // fe starts developing against v1: stored, returned in members and in the room detail.
    expect((await fe.dev('developing', 1)).error).toBeUndefined();
    expect(await stored(fe)).toMatchObject({ status: 'developing', contractVersion: 1 });
    expect(await view(slug, fe)).toMatchObject({
      development: { status: 'developing', contract_version: 1, updated_at: expect.any(String) },
    });
    // Presence is separate: the backend never reported, so it has no progress at all.
    expect(await view(slug, be)).not.toHaveProperty('development');

    // fe listens by mention only; the backend then updates the contract.
    const feWait = fe.wait({ only_when_mentioned: true });
    await until(() => hub.services.access.isWaiting(fe.id));
    const before = (await messages(slug)).length;
    await be.wait({ after_seq: be.sync.current_seq, timeout_seconds: 1 }).catch(() => undefined);
    expect((await be.board('contract', GOOD + '\n\nv2', 1)).version).toBe(2);

    const woke = await feWait;
    expect(woke.timed_out).toBe(false);
    const notice = woke.messages.find((m) => m.content.includes('Development in progress'))!;
    expect(notice.sender_type).toBe('system');
    expect(notice.mentions).toEqual([fe.id]);
    expect(notice.content).toContain('moved from v1 to v2');
    expect(notice.content).toContain('changes no code');
    expect(notice.content).not.toContain('Implementation reported against');
    // One update message plus one notice; the backend (not developing) is not named.
    expect((await messages(slug)).length).toBe(before + 2);
    expect(woke.members_status.find((m) => m.participant_id === fe.id)?.development).toMatchObject({
      status: 'developing',
      contract_version: 1,
    });

    // Still the same seat: one frontend, listening again, questions reach it by mention.
    const seats = (await hub.services.repo.listParticipants(await roomId(slug))).filter(
      (m) => m.role === 'frontend' && m.status !== 'left',
    );
    expect(seats).toHaveLength(1);
    const feWait2 = fe.wait({ only_when_mentioned: true });
    await until(() => hub.services.access.isWaiting(fe.id));
    await be.post('Does the refund list page need paging?', {
      kind: 'question',
      mentions: ['frontend'],
    });
    const asked = await feWait2;
    expect(asked.timed_out).toBe(false);
    expect(asked.owed_question_seqs).toHaveLength(1);
    expect(asked.next_action.do).toBe('answer');

    // The member checked the new version and reports it again: same status, new version.
    const answered = await fe.post('Yes, 20 per page.', {
      kind: 'answer',
      reply_to_seq: asked.owed_question_seqs![0],
      development: { status: 'developing', contract_version: 2 },
    });
    expect(answered.error).toBeUndefined();
    expect(await stored(fe)).toMatchObject({ status: 'developing', contractVersion: 2 });
  });

  it('wakes a bug developer when the first contract appears, without creating another seat', async () => {
    const { be, fe } = await integrateRoom('bug');
    expect((await fe.dev('developing')).error).toBeUndefined();
    const waiting = fe.wait({ only_when_mentioned: true });
    await until(() => hub.services.access.isWaiting(fe.id));
    await be.board('contract', GOOD, 0);
    const res = await waiting;
    expect(res.timed_out).toBe(false);
    expect(res.messages.filter((m) => m.mentions.includes(fe.id))).toHaveLength(1);
    expect(res.members_status.filter((m) => m.participant_id === fe.id)).toHaveLength(1);
  });

  it('rejects stale versions without recording, burning the token or posting', async () => {
    const { slug, be, fe } = await integrateRoom();
    await be.board('contract', GOOD + '\n\nv2', 1);
    await fe.wait({ after_seq: fe.sync.current_seq, timeout_seconds: 1 });
    const count = (await messages(slug)).length;

    const stale = await fe.dev('developing', 1);
    expect(stale.error).toBe('INVALID_ARGUMENT');
    expect(stale.message).toContain('stale');
    expect(stale.message).toContain('board_get');
    expect((await fe.dev('developing', 3)).error).toBe('INVALID_ARGUMENT');
    // A feature room with a contract wants the version for work that claims to follow it.
    expect((await fe.dev('developing')).error).toBe('INVALID_ARGUMENT');
    expect(await stored(fe)).toBeNull();
    expect((await messages(slug)).length).toBe(count);

    // The same token still works for the corrected post.
    const ok = await fe.dev('developing', 2);
    expect(ok.error).toBeUndefined();
    expect(await stored(fe)).toMatchObject({ status: 'developing', contractVersion: 2 });
  });

  it('keeps ready advice and the all-ready announcement back until the work is passed', async () => {
    const { slug, be, fe } = await integrateRoom();
    await fe.dev('developing', 1);
    // The member says ready by hand while its own progress says developing.
    expect((await fe.post('Looks fine', { ready: true })).error).toBeUndefined();

    const waited = await be.wait({ timeout_seconds: 1 });
    expect(waited.next_action.do).toBe('wait');
    expect(waited.next_action.why).toContain('still developing');
    const announced = () =>
      messages(slug).then((ms) => ms.some((m) => m.content.includes('are ready to finish')));
    expect(await announced()).toBe(false);

    // Passing needs a deployed delivery that belongs to the current work.
    const noDelivery = await fe.dev('passed', 1);
    expect(noDelivery.error).toBe('INVALID_ARGUMENT');
    expect(noDelivery.message).toContain('deployed');
    const implemented = await fe.deliver({ status: 'implemented' });
    expect(implemented.error).toBeUndefined();
    expect(await stored(fe)).toMatchObject({ status: 'implemented', contractVersion: 1 });
    expect((await fe.dev('passed', 1)).error).toBe('INVALID_ARGUMENT');
    expect((await fe.deliver()).error).toBeUndefined();
    expect(await stored(fe)).toMatchObject({ status: 'deployed', contractVersion: 1 });
    expect((await view(slug, fe)).development.status).toBe('deployed');
    // A previous ready flag must not turn deployment into a verified pass.
    const unverified = await be.wait({ after_seq: 0 });
    expect(unverified.next_action.do).toBe('wait');
    expect(unverified.next_action.why).toContain('verification');
    expect(await announced()).toBe(false);

    expect((await fe.dev('passed', 1)).error).toBeUndefined();
    expect(await stored(fe)).toMatchObject({ status: 'passed', contractVersion: 1 });
    expect(await announced()).toBe(true);
    const after = await be.wait({ timeout_seconds: 1 });
    expect(after.next_action.do).toBe('advance_stage');
  });

  it('does not let an old delivery or an old version pass restarted or changed work', async () => {
    const { slug, be, fe } = await integrateRoom();
    await fe.dev('developing', 1);
    await fe.deliver();
    expect((await fe.dev('passed', 1)).error).toBeUndefined();

    // Work starts again: the delivery from before cannot pass it.
    await fe.dev('developing', 1);
    const reused = await fe.dev('passed', 1);
    expect(reused.error).toBe('INVALID_ARGUMENT');
    expect(reused.message).toContain('does not belong to your current work');
    expect(await stored(fe)).toMatchObject({ status: 'developing' });

    // A failed integration is not passed with the delivery it failed on either.
    await fe.deliver();
    await fe.dev('failed', 1, { ready: true });
    expect((await be.wait({ timeout_seconds: 1 })).next_action.why ?? '').toContain('failed');
    expect((await fe.dev('passed', 1)).error).toBe('INVALID_ARGUMENT');

    // The contract moves: the delivery is stale and the new version needs a new delivery.
    await fe.deliver();
    expect((await fe.dev('passed', 1)).error).toBeUndefined();
    await be.board('contract', GOOD + '\n\nv2', 1);
    await fe.wait({ after_seq: fe.sync.current_seq, timeout_seconds: 1 });
    expect((await fe.dev('passed', 1)).error).toBe('INVALID_ARGUMENT');
    const mismatch = await fe.dev('passed', 2);
    expect(mismatch.error).toBe('INVALID_ARGUMENT');
    expect(mismatch.message).toContain('v1');
    // Even a registered pass does not support "ready" advice once the version it used is old.
    const waited = await be.wait({ after_seq: be.sync.current_seq, timeout_seconds: 1 });
    expect(waited.next_action.do).not.toBe('advance_stage');
    await fe.deliver();
    expect((await fe.dev('passed', 2)).error).toBeUndefined();
    expect(await stored(fe)).toMatchObject({ status: 'passed', contractVersion: 2 });
    expect((await view(slug, fe)).development.contract_version).toBe(2);
  });

  it('names a member once when the delivery and the development are both behind, and skips members who left', async () => {
    const { slug, be, fe } = await integrateRoom();
    const appClient = await connect();
    const app = await join(appClient, slug, 'app');
    await app.wait({ after_seq: 0 });
    await app.dev('developing', 1);
    await fe.dev('developing', 1);
    await fe.deliver({ status: 'implemented' });
    await app.post('leaving now', {});
    await call(appClient, 'room_leave', { room: slug, participant_id: app.id, summary: 'bye' });

    await be.wait({ after_seq: be.sync.current_seq, timeout_seconds: 1 });
    await be.board('contract', GOOD + '\n\nv2', 1);
    const system = (await messages(slug)).filter(
      (m) => m.sender_type === 'system' && m.content.includes('moved from v1 to v2'),
    );
    expect(system).toHaveLength(1);
    expect(system[0]!.mentions).toEqual([fe.id]);
    expect(system[0]!.content).toContain('Development in progress on an older version');
    expect(system[0]!.content).not.toContain('Implementation reported against');
    expect(system[0]!.content).not.toContain('app');
  });

  it('keeps progress over a reconnect and accepts the same status again with a new version', async () => {
    const { slug, be, fe } = await integrateRoom();
    await fe.dev('developing', 1);
    await be.board('contract', GOOD + '\n\nv2', 1);

    const again = await connect();
    const back = await call<JoinResult>(again, 'room_join', {
      room: slug,
      role: 'frontend',
      participant_id: fe.id,
    });
    expect(back.participant_id).toBe(fe.id);
    expect(back.resumed).toBeDefined();
    expect(back.members.find((m) => m.participant_id === fe.id)?.development).toMatchObject({
      status: 'developing',
      contract_version: 1,
    });
    expect(
      (await hub.services.repo.listParticipants(await roomId(slug))).filter(
        (m) => m.role === 'frontend',
      ),
    ).toHaveLength(1);

    const fe2 = new Agent(again, slug, fe.id, back.sync);
    expect((await fe2.dev('developing', 2)).error).toBeUndefined();
    expect(await stored(fe2)).toMatchObject({ status: 'developing', contractVersion: 2 });
  });

  it('refuses invalid input before it can change progress or lift a pause', async () => {
    const { slug, be, fe } = await integrateRoom();
    await fe.dev('developing', 1);
    const id = await roomId(slug);
    const pause = async () =>
      hub.services.repo.updateRoom(id, {
        status: 'paused',
        settings: { pauseKind: 'idle', pauseReason: 'quiet' },
      });
    await pause();

    const bad = await fe.dev('passed', 1);
    expect(bad.error).toBe('INVALID_ARGUMENT');
    expect((await hub.services.repo.findRoom(id))!.status).toBe('paused');
    expect(await stored(fe)).toMatchObject({ status: 'developing' });
    // A status members cannot post is refused by the schema.
    const wrong = await fe.client.callTool({
      name: 'msg_post',
      arguments: {
        room: slug,
        participant_id: fe.id,
        content: 'x',
        development: { status: 'deployed' },
        expected_last_seq: fe.sync.current_seq,
        reply_token: fe.sync.reply_token,
      },
    });
    expect(wrong.isError).toBe(true);
    expect((await hub.services.repo.findRoom(id))!.status).toBe('paused');

    // A valid report does resume it, like any post.
    expect((await fe.dev('developing', 1)).error).toBeUndefined();
    expect((await hub.services.repo.findRoom(id))!.status).toBe('open');

    // Wrong stage: nothing recorded.
    await be.wait({ after_seq: be.sync.current_seq, timeout_seconds: 1 });
    await be.stage('finalize');
    await fe.wait({ after_seq: fe.sync.current_seq, timeout_seconds: 1 });
    const early = await fe.dev('pending', 1);
    expect(early.error).toBe('INVALID_ARGUMENT');
    expect(early.message).toContain('integrate');
    expect(await stored(fe)).toMatchObject({ status: 'developing' });
  });

  it('does not store progress when the post itself is refused as stale', async () => {
    const { be, fe } = await integrateRoom();
    await fe.dev('developing', 1);
    const old = fe.sync;
    await be.wait({ after_seq: be.sync.current_seq, timeout_seconds: 1 });
    await be.post('Something new for everyone');
    const refused = await fe.post('late', { development: { status: 'failed' } }, old);
    expect(refused.error).toBe('STALE_CONTEXT');
    expect(await stored(fe)).toMatchObject({ status: 'developing' });
  });

  it('lets bugs report without a contract and non-code roles pass without a delivery', async () => {
    const { slug, be, fe } = await integrateRoom('bug');
    expect((await fe.dev('developing')).error).toBeUndefined();
    expect(await stored(fe)).toMatchObject({ status: 'developing', contractVersion: null });
    expect((await fe.dev('developing', 1)).error).toBe('INVALID_ARGUMENT');
    await fe.deliver({ contract_check: 'not_applicable' });
    expect((await fe.dev('passed')).error).toBeUndefined();
    expect(await stored(fe)).toMatchObject({ status: 'passed', contractVersion: null });
    expect((await view(slug, fe)).development.status).toBe('passed');

    const qa = await join(await connect(), slug, 'qa');
    await qa.wait({ after_seq: 0 });
    expect((await qa.dev('passed')).error).toBeUndefined();
    await be.wait({ after_seq: be.sync.current_seq, timeout_seconds: 1 });
  });

  it('tells the Web a member changed when progress is posted or delivered', async () => {
    const { slug, fe } = await integrateRoom();
    const id = await roomId(slug);
    const events: string[] = [];
    const off = hub.services.bus.subscribe((e) => {
      if (e.type === 'participant.updated' && e.roomId === id) events.push(e.participantId);
    });
    try {
      await fe.dev('developing', 1);
      expect(events).toContain(fe.id);
      events.length = 0;
      await fe.deliver();
      expect(events).toContain(fe.id);
      events.length = 0;
      // Refused progress changes nothing, so nobody is told.
      await fe.dev('passed', 2);
      expect(events).not.toContain(fe.id);
    } finally {
      off();
    }
  });

  it('leaves old clients alone: no progress field, deliveries outside integrate record nothing', async () => {
    const slug = `DEV-${++n}`;
    const client = await connect();
    const created = await call<JoinResult>(client, 'room_create', {
      title: slug,
      slug,
      type: 'feature',
      role: 'backend',
    });
    const be = new Agent(client, slug, created.participant_id, created.sync);
    expect((await be.post('plain post, no development')).error).toBeUndefined();
    expect((await be.deliver({ status: 'implemented' })).error).toBeUndefined();
    expect(await stored(be)).toBeNull();
    expect(await view(slug, be)).not.toHaveProperty('development');
    const dev = await be.dev('developing');
    expect(dev.error).toBe('INVALID_ARGUMENT');
  });
});
