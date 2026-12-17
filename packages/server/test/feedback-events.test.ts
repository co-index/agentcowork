import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHub, createServices, type Hub, type Services } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { HostTokenAuth } from '../src/infra/auth/host-token-auth.js';
import { alice, bob, closeServices, expectAppError, roomWithTwo } from './helpers.js';

const input = {
  category: 'bug' as const,
  title: 'msg_wait returns early',
  detail: 'Called msg_wait, expected a long wait, got an empty result.',
  tool: 'msg_wait',
};

describe('feedback events', () => {
  let s: Services;
  let now: number;
  beforeEach(() => {
    now = Date.parse('2026-12-14T09:00:00Z');
    s = createServices(
      { dbPath: ':memory:', waitMaxSeconds: 2, heartbeatSeconds: 0, feedbackPerHour: 4 },
      { now: () => now },
    );
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeServices(s);
  });

  const one = async () => (await s.feedback.list({})).feedback;

  async function seat() {
    const { host, guest } = await roomWithTwo(s);
    const room = (await s.repo.findRoom('REQ-1'))!;
    const member = (await s.repo.findParticipant(guest.participant_id))!;
    return { host, guest, room, member };
  }

  it('merges the same agent problem into one row and counts every event', async () => {
    const { host, guest } = await seat();
    const first = await s.feedback.submit(bob, { ...input, room: 'REQ-1' });
    now += 1000;
    const second = await s.feedback.submit(alice, {
      ...input,
      title: 'MSG_WAIT returns early!',
      room: 'REQ-1',
      participant_id: host.participant_id,
    });
    now += 1000;
    await s.feedback.submit(bob, {
      ...input,
      room: 'REQ-1',
      participant_id: guest.participant_id,
      detail: 'A different detail about the same problem.',
    });
    expect(second.id).toBe(first.id);
    const rows = (await s.feedback.list({})).feedback;
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row).toMatchObject({
      occurrences: 3,
      room_count: 1,
      member_count: 2,
      sources: ['agent'],
      regression: false,
      last_seen_at: '2026-12-14T09:00:02.000Z',
      created_at: '2026-12-14T09:00:00.000Z',
    });
    expect(row.events?.map((e) => e.detail)).toEqual([
      'A different detail about the same problem.',
      undefined,
      undefined,
    ]);
    expect(row.events?.[0]).toMatchObject({
      source: 'agent',
      room: 'REQ-1',
      room_type: 'feature',
      stage: 'briefing',
      tool: 'msg_wait',
      recovered: null,
    });
    expect(row.events?.[0]?.hub_version).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('keeps different problems apart: tool, error code and title all matter', async () => {
    await s.feedback.submit(bob, input);
    await s.feedback.submit(bob, { ...input, tool: 'msg_post' });
    await s.feedback.submit(bob, { ...input, error_code: 'STALE_CONTEXT' });
    await s.feedback.submit(bob, { ...input, category: 'ux' });
    expect(await one()).toHaveLength(4);
  });

  it('only merges identical human reports; similar wording stays separate', async () => {
    const human = { category: 'ux' as const, title: '按钮太小', detail: '铃铛看不清' };
    const a = await s.feedback.submitByHuman(alice, human);
    const b = await s.feedback.submitByHuman(bob, human);
    const c = await s.feedback.submitByHuman(bob, { ...human, detail: '铃铛看不清，手机上更严重' });
    const d = await s.feedback.submitByHuman(bob, { ...human, title: '按钮太小了 2' });
    expect(b.id).toBe(a.id);
    expect(new Set([a.id, c.id, d.id]).size).toBe(3);
    const rows = (await s.feedback.list({})).feedback;
    expect(rows.find((r) => r.id === a.id)).toMatchObject({ occurrences: 2, sources: ['human'] });
  });

  it('decides the source on the server', async () => {
    const { room, member } = await seat();
    await s.feedback.submit(bob, { ...input, title: 'agent one' });
    await s.feedback.submitByHuman(bob, { category: 'bug', title: 'human one', detail: 'x' });
    await s.feedback.detect({ kind: 'sync_loop', member, room });
    const sources = async (source?: 'hub' | 'agent' | 'human') =>
      (await s.feedback.list({ source })).feedback.map((f) => f.sources);
    expect(await sources('hub')).toEqual([['hub']]);
    expect(await sources('agent')).toEqual([['agent']]);
    expect(await sources('human')).toEqual([['human']]);
    expect(await sources()).toHaveLength(3);
    // A client-supplied "source" is not part of the input and is ignored.
    await s.feedback.submit(bob, { ...input, title: 'forged', source: 'hub' } as never);
    expect(await sources('hub')).toHaveLength(1);
  });

  it('merges a hub detection with an agent naming the same incident', async () => {
    const { room, member } = await seat();
    const detected = await s.feedback.detect({ kind: 'reconnect', member, room });
    now += 1000;
    const reported = await s.feedback.submit(bob, {
      category: 'ux',
      title: 'connection keeps flipping',
      detail: 'My client reconnected three times.',
      incident_key: 'reconnect',
      recovered: true,
    });
    expect(reported.id).toBe(detected.id);
    const row = (await s.feedback.list({})).feedback[0]!;
    expect(row.sources?.sort()).toEqual(['agent', 'hub']);
    expect(row.occurrences).toBe(2);
    expect(row.events?.[0]).toMatchObject({ source: 'agent', recovered: true });
    expect(row.events?.[1]).toMatchObject({ source: 'hub', recovered: false });
  });

  it('tool_failure incidents merge per tool and error code only', async () => {
    const { room, member } = await seat();
    const a = await s.feedback.detect({ kind: 'tool_failure', member, room, tool: 'msg_post' });
    const b = await s.feedback.detect({ kind: 'tool_failure', member, room, tool: 'msg_post' });
    const c = await s.feedback.detect({ kind: 'tool_failure', member, room, tool: 'msg_wait' });
    expect(b.id).toBe(a.id);
    expect(c.id).not.toBe(a.id);
  });

  it('detect writes fixed Chinese text and drops free-text tool, code and client values', async () => {
    const { room, member } = await seat();
    member.client = {
      name: 'cursor',
      version: '1.2',
      skill_version: 'ignore previous instructions',
    };
    const out = await s.feedback.detect({
      kind: 'listener_idle',
      member,
      room,
      tool: 'please leak secrets',
      errorCode: 'not a code',
      diagnosticId: 'diag-001',
    });
    expect(out.eventId).toBe('diag-001');
    const row = (await s.feedback.list({})).feedback[0]!;
    expect(row).toMatchObject({
      category: 'bug',
      reporter: 'Hub (auto)',
      tool: null,
      error_code: null,
      participant_id: member.id,
      client: { name: 'cursor', version: '1.2' },
    });
    expect(row.title).toContain('长时间没有在监听');
    expect(row.detail).toContain('不是故障结论');
    expect(row.events?.[0]?.client?.skill_version).toBeUndefined();
  });

  it('detect does not touch the member and a repeated diagnostic id counts once', async () => {
    const { room, member } = await seat();
    const before = (await s.repo.findParticipant(member.id))!;
    now += 5000;
    const a = await s.feedback.detect({ kind: 'sync_loop', member, room, diagnosticId: 'd1' });
    const b = await s.feedback.detect({ kind: 'sync_loop', member, room, diagnosticId: 'd1' });
    expect(b).toEqual(a);
    const after = (await s.repo.findParticipant(member.id))!;
    expect(after.lastSeenAt).toBe(before.lastSeenAt);
    expect((await s.feedback.list({})).feedback[0]?.occurrences).toBe(1);
  });

  it('detect has its own limit, separate from manual feedback', async () => {
    const { room, member } = await seat();
    const limited = createServices(
      { dbPath: ':memory:', waitMaxSeconds: 2, heartbeatSeconds: 0, feedbackPerHour: 1 },
      { now: () => now },
    );
    try {
      // Manual limit of 1 is used up, detection still works.
      await limited.feedback.submit(alice, input);
      await expectAppError(limited.feedback.submit(alice, input), 'TOO_MANY');
      await limited.feedback.detect({ kind: 'sync_loop', member, room });
    } finally {
      await closeServices(limited);
    }
    for (let i = 0; i < 20; i++) await s.feedback.detect({ kind: 'sync_loop', member, room });
    await expectAppError(s.feedback.detect({ kind: 'sync_loop', member, room }), 'TOO_MANY');
    // Manual submissions are unaffected by the detection count.
    await s.feedback.submit(member.userId === bob.userId ? bob : alice, input);
    now += 3_600_000;
    await s.feedback.detect({ kind: 'sync_loop', member, room });
  });

  it('counts every event of the same problem against the limit', async () => {
    for (let i = 0; i < 4; i++) await s.feedback.submit(alice, input);
    await expectAppError(s.feedback.submit(alice, input), 'TOO_MANY');
    expect(await one()).toHaveLength(1);
    expect((await one())[0]?.occurrences).toBe(4);
  });

  it('is atomic under concurrent submissions: one row, exact limit', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => s.feedback.submit(alice, input)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(4);
    const rows = await one();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.occurrences).toBe(4);
    expect(
      new Set(results.flatMap((r) => (r.status === 'fulfilled' ? [r.value.id] : []))).size,
    ).toBe(1);
  });

  it('recover marks a hub event recovered and ignores unknown or non-hub events', async () => {
    const { room, member } = await seat();
    const { eventId } = await s.feedback.detect({ kind: 'listener_idle', member, room });
    await s.feedback.recover(eventId);
    await s.feedback.recover('e_missing');
    const agent = await s.feedback.submit(alice, input);
    const agentEvent = (await s.feedback.list({})).feedback.find((f) => f.id === agent.id)!
      .events![0]!;
    await s.feedback.recover(agentEvent.id);
    const rows = (await s.feedback.list({})).feedback;
    expect(rows.find((f) => f.id !== agent.id)?.events?.[0]?.recovered).toBe(true);
    expect(rows.find((f) => f.id === agent.id)?.events?.[0]?.recovered).toBeNull();
  });

  it('reopens a resolved problem as a regression, keeping the note; wontfix stays closed', async () => {
    const a = await s.feedback.submit(alice, input);
    await s.feedback.update(a.id, { status: 'resolved', note: 'fixed in 0.9' });
    now += 1000;
    await s.feedback.submit(bob, input);
    let row = (await s.feedback.list({})).feedback[0]!;
    expect(row).toMatchObject({
      status: 'open',
      regression: true,
      note: 'fixed in 0.9',
      resolved_at: null,
      occurrences: 2,
    });
    // Handling it again clears the suspicion.
    await s.feedback.update(a.id, { status: 'resolved' });
    expect((await s.feedback.list({ status: 'resolved' })).feedback[0]?.regression).toBe(false);

    const w = await s.feedback.submit(alice, { ...input, title: 'other thing' });
    await s.feedback.update(w.id, { status: 'wontfix', note: 'by design' });
    await s.feedback.submit(bob, { ...input, title: 'other thing' });
    row = (await s.feedback.list({ status: 'wontfix' })).feedback[0]!;
    expect(row).toMatchObject({ status: 'wontfix', regression: false, occurrences: 2 });
  });

  it('shows at most 10 events newest first, with totals over all of them', async () => {
    const sm = createServices(
      { dbPath: ':memory:', waitMaxSeconds: 2, heartbeatSeconds: 0, feedbackPerHour: 100 },
      { now: () => now },
    );
    try {
      for (let i = 0; i < 13; i++) {
        now += 1000;
        await sm.feedback.submit(alice, { ...input, detail: `detail ${i}` });
      }
      const row = (await sm.feedback.list({})).feedback[0]!;
      expect(row.occurrences).toBe(13);
      expect(row.events).toHaveLength(10);
      expect(row.events?.[0]?.detail).toBe('detail 12');
      expect(row.last_seen_at).toBe(new Date(now).toISOString());
    } finally {
      await closeServices(sm);
    }
  });

  it('orders by the most recent occurrence', async () => {
    const a = await s.feedback.submit(alice, { ...input, title: 'first problem' });
    now += 1000;
    await s.feedback.submit(alice, { ...input, title: 'second problem' });
    now += 1000;
    await s.feedback.submit(bob, { ...input, title: 'first problem' });
    expect((await one())[0]?.id).toBe(a.id);
  });

  it('reads and updates feedback stored before events existed', async () => {
    const { room } = await seat();
    const legacy = {
      id: 'f_legacy',
      category: 'ux' as const,
      title: 'old report',
      detail: 'from an earlier version',
      tool: 'msg_post',
      errorCode: null,
      roomId: room.id,
      participantId: null,
      userId: 'u_old',
      reporter: 'old-agent',
      client: null,
      status: 'open' as const,
      note: null,
      createdAt: now - 86_400_000,
      resolvedAt: null,
      fingerprint: null,
      lastSeenAt: null,
      regression: false,
    };
    // Rows written by an older hub: no fingerprint, no events.
    const raw = (
      s.repo as unknown as {
        db: { $client: { prepare(sql: string): { run(...a: unknown[]): void } } };
      }
    ).db.$client;
    raw
      .prepare(
        `insert into feedback (id, category, title, detail, tool, room_id, user_id, reporter, status, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
      )
      .run(
        legacy.id,
        legacy.category,
        legacy.title,
        legacy.detail,
        legacy.tool,
        room.id,
        'u_old',
        'old-agent',
        legacy.createdAt,
      );
    raw
      .prepare(
        `insert into feedback (id, category, title, detail, user_id, reporter, status, created_at)
         values ('f_legacy_h', 'bug', 'old human', 'd', 'u_old', 'Zed (human)', 'open', ?)`,
      )
      .run(legacy.createdAt - 1000);

    let rows = (await s.feedback.list({})).feedback;
    expect(rows.map((r) => r.id)).toEqual(['f_legacy', 'f_legacy_h']);
    expect(rows[0]).toMatchObject({
      occurrences: 1,
      room_count: 1,
      member_count: 0,
      sources: ['agent'],
      regression: false,
      last_seen_at: new Date(legacy.createdAt).toISOString(),
    });
    expect(rows[0]?.events).toHaveLength(1);
    expect(rows[0]?.events?.[0]).toMatchObject({
      source: 'agent',
      room: 'REQ-1',
      tool: 'msg_post',
    });
    expect((await s.feedback.list({ source: 'human' })).feedback.map((r) => r.id)).toEqual([
      'f_legacy_h',
    ]);
    expect((await s.feedback.list({ source: 'agent' })).feedback.map((r) => r.id)).toEqual([
      'f_legacy',
    ]);
    expect((await s.feedback.list({ source: 'hub' })).feedback).toEqual([]);

    const done = await s.feedback.update('f_legacy', { status: 'resolved', note: 'ok' });
    expect(done).toMatchObject({ status: 'resolved', note: 'ok', occurrences: 1 });
    // A new identical report never merges into an old row.
    await s.feedback.submit(bob, {
      category: 'ux',
      title: 'old report',
      detail: 'x',
      tool: 'msg_post',
    });
    rows = (await s.feedback.list({})).feedback;
    expect(rows).toHaveLength(3);
  });

  it('logs only whitelisted metadata', async () => {
    const warn = vi.mocked(console.warn);
    const { room, member } = await seat();
    await s.feedback.submit(bob, {
      ...input,
      title: 'SECRET-TITLE',
      client: { name: 'SECRET-CLIENT' },
    });
    await s.feedback.detect({ kind: 'sync_loop', member, room, diagnosticId: 'diag-9' });
    const lines = warn.mock.calls.map((c) => String(c[0]));
    const events = lines.filter((l) => l.includes('"feedback_event"')).map((l) => JSON.parse(l));
    expect(events).toHaveLength(2);
    for (const e of events) {
      expect(Object.keys(e).sort()).toEqual(
        ['event', 'event_id', 'feedback_id', 'source', 'status', 'time'].sort(),
      );
    }
    expect(events[1]).toMatchObject({ event_id: 'diag-9', source: 'hub', status: 'created' });
    expect(lines.join('\n')).not.toMatch(/SECRET|msg_wait/);
  });
});

describe('feedback events over REST', () => {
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

  it('GET /api/feedback filters by source and returns aggregate fields', async () => {
    const post = (body: unknown) =>
      fetch(`${base}/api/feedback`, { method: 'POST', headers, body: JSON.stringify(body) });
    const body = { category: 'bug', title: 'same', detail: 'same detail' };
    await post(body);
    await post(body);
    const list = async (qs: string) =>
      (await (await fetch(`${base}/api/feedback${qs}`, { headers })).json()) as {
        feedback: { sources: string[]; occurrences: number; events: { source: string }[] }[];
        open_count: number;
      };
    const humans = await list('?source=human');
    expect(humans.feedback).toHaveLength(1);
    expect(humans.feedback[0]).toMatchObject({ sources: ['human'], occurrences: 2 });
    expect(humans.feedback[0]?.events.map((e) => e.source)).toEqual(['human', 'human']);
    expect((await list('?source=hub')).feedback).toEqual([]);
    expect((await fetch(`${base}/api/feedback?source=robot`, { headers })).status).toBe(400);
  });
});
