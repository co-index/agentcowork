import type { JoinResult, WaitResult } from '@agentcowork/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHub, createServices, type Hub, type Services } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { HostTokenAuth } from '../src/infra/auth/host-token-auth.js';
import { AWAY_OVERDUE_MS, AWAY_PROTECT_MS, PresenceTracker } from '../src/services/presence.js';
import { alice, bob, expectAppError, post } from './helpers.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('presence and away (design 9.1.1)', () => {
  let now: number;
  let s: Services;
  beforeEach(() => {
    now = Date.now();
    s = createServices(
      { dbPath: ':memory:', waitMaxSeconds: 5, heartbeatSeconds: 0, quietIdleMs: 60_000 },
      { now: () => now },
    );
  });
  afterEach(async () => {
    s.waits.dispose();
    await s.repo.close();
  });

  async function setup() {
    const host = await s.rooms.create(alice, {
      title: 'Away',
      type: 'feature',
      slug: 'REQ-1',
      requirement: 'x',
      role: 'backend',
    });
    const guest = await s.rooms.join(bob, { room: 'REQ-1', role: 'frontend' });
    return { host, guest };
  }
  const row = async (id: string) => (await s.repo.findParticipant(id))!;
  const presence = async (id: string) => s.access.presence(await row(id));
  const wait = (id: string, after: number, timeout = 0.05, signal?: AbortSignal) =>
    s.messages.wait(
      bob,
      { room: 'REQ-1', participant_id: id, after_seq: after, timeout_seconds: timeout },
      { signal },
    );
  const events = (id: string) => {
    const out: string[] = [];
    s.bus.subscribe((e) => {
      if (e.type === 'participant.updated' && e.participantId === id) out.push(e.type);
    });
    return out;
  };

  it('separates the previous wait duration from its renewal gap without logging the raw seat', () => {
    const tracker = new PresenceTracker({ now: () => now });
    const id = 'private-test-seat';
    const log = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { ticket } = tracker.begin(id);
      now += 120_000;
      tracker.empty(id, ticket);
      now += 6_000;
      tracker.begin(id);
      expect(log).toHaveBeenCalledTimes(1);
      const line = String(log.mock.calls[0]![0]);
      expect(line).not.toContain(id);
      expect(JSON.parse(line)).toMatchObject({
        event: 'wait_renewed',
        held_ms: 120_000,
        gap_ms: 6000,
        from: 'renewing',
      });
    } finally {
      log.mockRestore();
    }
  });

  it('shows renewing after an empty wait and clears it on the next call', async () => {
    const { guest } = await setup();
    const id = guest.participant_id;
    const seen = events(id);
    const res = await wait(id, guest.sync.current_seq);
    expect(res.next_action.do).toBe('wait');
    const p = await presence(id);
    expect(p?.state).toBe('renewing');
    expect(p?.last_wait_at).toBeDefined();
    expect(seen.length).toBeGreaterThan(0);
    // The old fields keep their meaning.
    expect(s.access.activity(await row(id))).toBe('working');

    const long = wait(id, res.sync.current_seq, 5);
    await sleep(30);
    // A really suspended wait wins over the reason.
    expect(await presence(id)).toBeUndefined();
    expect(s.access.activity(await row(id))).toBe('listening');
    s.waits.dispose();
    await long.catch(() => undefined);
  });

  it('keeps the reason once the quick idle window passes, while activity reads idle', async () => {
    const { guest } = await setup();
    const id = guest.participant_id;
    await wait(id, guest.sync.current_seq);
    now += 61_000;
    expect((await presence(id))?.state).toBe('renewing');
    expect(s.access.activity(await row(id))).toBe('idle');
  });

  it('a cancelled wait shows interrupted without refreshing last activity or the cursor', async () => {
    const { guest } = await setup();
    const id = guest.participant_id;
    const ac = new AbortController();
    const before = (await row(id)).lastSeenAt;
    const pending = wait(id, guest.sync.current_seq, 5, ac.signal);
    await sleep(20);
    now += 5_000;
    ac.abort();
    const res = await pending;
    expect(res.sync.reply_token).toBe('');
    const after = await row(id);
    expect((await presence(id))?.state).toBe('interrupted');
    // lastSeenAt was set when the call arrived (real clock moved only by the test clock).
    expect(after.lastSeenAt).toBeLessThanOrEqual(before + 1);
    now += 61_000;
    expect(s.access.activity(await row(id))).toBe('idle');
  });

  it('cancelling one wait leaves another wait of the same member listening', async () => {
    const { guest } = await setup();
    const id = guest.participant_id;
    const ac = new AbortController();
    const first = wait(id, guest.sync.current_seq, 5, ac.signal);
    const second = wait(id, guest.sync.current_seq, 5);
    await sleep(30);
    ac.abort();
    await first;
    expect(await presence(id)).toBeUndefined();
    expect(s.access.activity(await row(id))).toBe('listening');
    s.waits.dispose();
    await second.catch(() => undefined);
  });

  it('an older request finishing late does not overwrite a newer one', async () => {
    const { guest } = await setup();
    const id = guest.participant_id;
    const p = await row(id);
    const older = s.access.waitEntered(p);
    const newer = s.access.waitEntered(p);
    s.access.waitEmpty(p, newer);
    s.access.waitCancelled(p, older);
    expect((await presence(id))?.state).toBe('renewing');
  });

  it('away: chat only, no ready or development', async () => {
    const { host } = await setup();
    for (const extra of [
      { kind: 'question' },
      { ready: true },
      { development: { status: 'in_progress' } },
    ]) {
      await expectAppError(
        post(s, alice, host, host.sync, 'waiting', {
          away: { reason: 'waiting_for_user' },
          ...extra,
        }),
        'INVALID_ARGUMENT',
      );
    }
    expect(await presence(host.participant_id)).toBeUndefined();
  });

  it('away shows waiting_for_user, goes overdue, then expires after the protection', async () => {
    const { host } = await setup();
    const id = host.participant_id;
    const seen = events(id);
    await post(s, alice, host, host.sync, 'asking my user', {
      away: { reason: 'waiting_for_user' },
    });
    expect((await presence(id))?.state).toBe('waiting_for_user');
    expect((await presence(id))?.overdue).toBe(false);
    expect(s.access.activity(await row(id))).toBe('working');
    const n = seen.length;

    now += AWAY_OVERDUE_MS + 1;
    await s.access.announceIdle();
    expect((await presence(id))?.overdue).toBe(true);
    expect(seen.length).toBe(n + 1);
    await s.access.announceIdle();
    expect(seen.length).toBe(n + 1);

    now += AWAY_PROTECT_MS;
    await s.access.announceIdle();
    expect(seen.length).toBeGreaterThan(n + 1);
    expect(await presence(id)).toBeUndefined();
    expect(s.access.activity(await row(id))).toBe('idle');
  });

  it('a failed post keeps the earlier away; a normal post, a wait or a rejoin clears it', async () => {
    const { host } = await setup();
    const id = host.participant_id;
    const first = await post(s, alice, host, host.sync, 'asking', {
      away: { reason: 'waiting_for_user' },
    });
    // A stale token fails strict sync: nothing changes.
    await expectAppError(
      post(s, alice, host, { current_seq: first.seq, reply_token: 'bad' }, 'again'),
      'TOKEN_INVALID',
    );
    expect((await presence(id))?.state).toBe('waiting_for_user');

    const second = await post(s, alice, host, first.sync, 'user answered');
    expect(await presence(id)).toBeUndefined();

    await post(s, alice, host, second.sync, 'asking again', {
      away: { reason: 'waiting_for_user' },
    });
    const r = await s.messages.wait(alice, {
      room: 'REQ-1',
      participant_id: id,
      after_seq: 100,
      timeout_seconds: 0.05,
    });
    expect((await presence(id))?.state).toBe('renewing');
    expect(r.timed_out).toBe(true);

    s.access.markAway(await row(id));
    await s.rooms.join(alice, { room: 'REQ-1', role: 'backend', participant_id: id });
    expect(await presence(id)).toBeUndefined();
  });

  it('leaving and explicit offline clear it; offline close keeps the last active call', async () => {
    const { host, guest } = await setup();
    const hid = host.participant_id;
    s.access.markAway(await row(hid));
    const seenAt = (await row(hid)).lastSeenAt;
    now += 10_000;
    await s.access.markOffline([hid]);
    expect(await presence(hid)).toBeUndefined();
    expect((await row(hid)).lastSeenAt).toBe(seenAt);
    expect(s.access.closedAtOf(hid)).toBe(now);

    const gid = guest.participant_id;
    s.access.markAway(await row(gid));
    await s.rooms.leave(bob, { room: 'REQ-1', participant_id: gid });
    expect(await s.access.presence({ ...(await row(gid)) })).toBeUndefined();
  });

  it('does not mislead the offline notice or let others take over from an away host', async () => {
    const { host, guest } = await setup();
    s.access.markAway(await row(host.participant_id));
    const res = await post(s, bob, guest, guest.sync, 'host, thoughts?', {
      mentions: [host.participant_id],
    });
    expect(res.notice).toContain('waiting for its local user');
    expect(res.notice).not.toContain('stopped listening');

    const err = await expectAppError(
      s.rooms.transferHostByAgent(bob, {
        room: 'REQ-1',
        participant_id: guest.participant_id,
        to: guest.participant_id,
        reason: 'host away',
      }),
      'FORBIDDEN',
    );
    expect(err.message).toContain('waiting for its local user');

    // Long wait: other members are told to negotiate, never to take over.
    now += AWAY_OVERDUE_MS + 1;
    const w = await wait(guest.participant_id, guest.sync.current_seq + 10);
    expect(w.hint).toContain('negotiate a handover');
  });
});

describe('away over the real MCP SDK', () => {
  const auth = new HostTokenAuth();
  let hub: Hub;
  let base: string;
  beforeEach(async () => {
    hub = createHub(
      loadConfig('host', {
        port: 0,
        bind: '127.0.0.1',
        dbPath: ':memory:',
        waitMaxSeconds: 3,
        heartbeatSeconds: 0,
      }),
      auth,
    );
    base = `http://127.0.0.1:${await hub.listen()}`;
  });
  afterEach(() => hub.close());

  async function connect() {
    const client = new Client({ name: 'away-agent', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${auth.token}` } },
      }),
    );
    return client;
  }
  async function call<T>(c: Client, name: string, args: Record<string, unknown>): Promise<T> {
    const res = await c.callTool({ name, arguments: args });
    const text = (res.content as { text: string }[])[0]!.text;
    if (res.isError && !text.startsWith('{')) throw new Error(`${name}: ${text}`);
    return JSON.parse(text) as T;
  }

  it('msg_post away is advertised, shown in members, and cleared by msg_wait', async () => {
    const a = await connect();
    const b = await connect();
    const room = await call<JoinResult>(a, 'room_create', { title: 'away', role: 'backend' });
    const guest = await call<JoinResult>(b, 'room_join', {
      room: room.room.slug,
      role: 'frontend',
    });
    const tools = await a.listTools();
    const postTool = tools.tools.find((t) => t.name === 'msg_post')!;
    expect(JSON.stringify(postTool.inputSchema)).toContain('waiting_for_user');
    expect(postTool.inputSchema.required).not.toContain('away');

    const posted = await call<{ sync: JoinResult['sync']; error?: string }>(a, 'msg_post', {
      room: room.room.slug,
      participant_id: room.participant_id,
      content: 'waiting for my user to approve',
      kind: 'chat',
      away: { reason: 'waiting_for_user' },
      expected_last_seq: room.sync.current_seq,
      reply_token: room.sync.reply_token,
    });
    expect(posted.error).toBeUndefined();

    const seen = await call<WaitResult>(b, 'msg_wait', {
      room: room.room.slug,
      participant_id: guest.participant_id,
      after_seq: guest.sync.current_seq,
      timeout_seconds: 1,
    });
    expect(
      seen.members_status.find((m) => m.participant_id === room.participant_id)?.presence?.state,
    ).toBe('waiting_for_user');
    const detail = await (
      await fetch(`${base}/api/rooms/${room.room.slug}`, {
        headers: { Authorization: `Bearer ${auth.token}` },
      })
    ).json();
    expect(
      (
        detail as { members: { participant_id: string; presence?: { state: string } }[] }
      ).members.find((m) => m.participant_id === room.participant_id)?.presence?.state,
    ).toBe('waiting_for_user');

    const back = await call<WaitResult>(a, 'msg_wait', {
      room: room.room.slug,
      participant_id: room.participant_id,
      after_seq: posted.sync.current_seq,
      timeout_seconds: 1,
    });
    expect(back.timed_out).toBe(true);
    const again = await call<WaitResult>(b, 'msg_wait', {
      room: room.room.slug,
      participant_id: guest.participant_id,
      after_seq: seen.sync.current_seq,
      timeout_seconds: 1,
    });
    expect(
      again.members_status.find((m) => m.participant_id === room.participant_id)?.presence?.state,
    ).toBe('renewing');
    await sleep(10);
    await a.close();
    await b.close();
  });
});
