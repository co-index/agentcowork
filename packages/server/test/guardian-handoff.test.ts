import type { MessageView } from '@agentcowork/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Agent,
  LONG,
  until,
  type Json,
  Guard,
  cleanup,
  connect,
  guardToken,
  isReleased,
  listening,
  memberView,
  msgs,
  call,
  reconnects,
  scenario,
  snapshot,
  startHub,
} from './guardian-support.js';

/** Temporary guardian handoff (design 12.5): lifecycle, tickets and failures. Credentials are never printed. */

afterEach(cleanup);

describe.each(['feature', 'bug'] as const)('guardian handoff in a %s room', (type) => {
  it('hands over, guards through normal rounds and hands back without side effects', async () => {
    const { base, hub } = await startHub();
    const { slug, be, fe } = await scenario(base, type);
    const before = await reconnects(hub, slug);
    const feBefore = await snapshot(hub, fe);

    const d = await fe.delegate();
    expect(d.error).toBeUndefined();
    expect(d.participant_id).toBe(fe.id);
    expect(d.handoff).toMatchObject({
      state: 'pending',
      listening: false,
      generation: expect.any(Number),
      since_seq: expect.any(Number),
    });
    expect(typeof d.handoff.ticket).toBe('string');
    expect(typeof d.handoff.reclaim_token).toBe('string');
    expect((await memberView(base, fe)).listener.state).toBe('pending');
    // Identity, host and client mode stay as they were.
    expect((await snapshot(hub, fe)).host).toBe(feBefore.host);
    expect((await memberView(base, fe)).client?.mode).toBe('foreground');

    const gc = await connect(base);
    const accepted = await fe.handoff({ action: 'accept', token: d.handoff.ticket }, gc);
    expect(accepted.error).toBeUndefined();
    const guard = new Guard(fe, gc, guardToken(accepted), d.handoff.since_seq);
    expect(typeof guard.token).toBe('string');
    // Accepting is not listening yet: the primary must wait for a real msg_wait.
    expect(
      (await fe.handoff({ action: 'status', token: d.handoff.reclaim_token })).handoff,
    ).toMatchObject({
      state: 'guardian',
      listening: false,
    });

    // Round 1: the guardian waits, a peer talks, the guardian answers.
    let w = guard.wait();
    await until(() => listening(fe, d));
    const view = await memberView(base, fe);
    expect(view.listener.state).toBe('guardian');
    expect(view.activity).toBe('listening');
    await be.post('peer says hello', { mentions: [fe.id] });
    const got = await w;
    expect(got.messages.map((m: MessageView) => m.content)).toContain('peer says hello');
    expect((await guard.post('guardian ack')).error).toBeUndefined();
    expect(
      (await be.wait({ after_seq: be.sync.current_seq })).messages.map(
        (m: MessageView) => m.content,
      ),
    ).toContain('guardian ack');

    // Round 2: a question is answered through the guardian with kind answer.
    w = guard.wait();
    await until(() => listening(fe, d));
    const q = await be.post('peer asks', { kind: 'question', mentions: [fe.id] });
    const asked = await w;
    expect(asked.messages.some((m: MessageView) => m.content === 'peer asks')).toBe(true);
    expect(
      (await guard.post('guardian answer', { kind: 'answer', reply_to_seq: q.seq })).error,
    ).toBeUndefined();

    // Round 3 is still waiting when the primary comes back.
    w = guard.wait({}, LONG);
    await until(() => listening(fe, d));
    await be.wait();
    expect((await be.post('while handed over')).error).toBeUndefined();
    await w; // consumed by the guardian
    const stale = guard.wait({}, LONG);
    await until(() => listening(fe, d));
    const main = await connect(base); // a different MCP session reclaims with the reclaim_token
    const back = await fe.handoff({ action: 'reclaim', token: d.handoff.reclaim_token }, main);
    expect(back.error).toBeUndefined();
    expect(back.participant_id).toBe(fe.id);
    expect(isReleased(await stale)).toBe(true);
    expect(isReleased(await guard.post('too late'))).toBe(true);
    expect(isReleased(await guard.wait({ timeout_seconds: 1 }))).toBe(true);
    expect((await memberView(base, fe)).listener.state).toBe('primary');

    // Primary backfills from since_seq, then carries on with the newest sync.
    const list = await call(main, 'msg_list', {
      room: slug,
      after_seq: d.handoff.since_seq,
      limit: 100,
    });
    const seen = list.messages.map((m: MessageView) => m.content);
    expect(seen).toEqual(
      expect.arrayContaining([
        'peer says hello',
        'guardian ack',
        'peer asks',
        'guardian answer',
        'while handed over',
      ]),
    );
    expect((await fe.wait()).error).toBe('FORBIDDEN');
    const primary = new Agent(main, slug, fe.id, fe.role, back.sync);
    const resumed = await primary.wait({ after_seq: d.handoff.since_seq });
    expect(resumed.sync).toBeDefined();
    expect((await primary.post('primary back')).error).toBeUndefined();

    // No reconnect noise from any of the round trips.
    expect(await reconnects(hub, slug)).toBe(before);
    const guarded = (await msgs(hub, slug)).filter((m) => m.content === 'guardian ack');
    expect(guarded[0]!.participant_id).toBe(fe.id);
  });
});

describe('guardian tickets and failures', () => {
  it('rejects bad, reused, crossed and stale credentials; only one accept wins', async () => {
    const { base } = await startHub();
    const { fe, be } = await scenario(base);

    expect((await fe.handoff({ action: 'accept', token: 'not-a-ticket' })).error).toBeDefined();
    expect((await fe.handoff({ action: 'status', token: 'nope' })).error).toBeDefined();
    expect(
      (
        await fe.handoff({
          action: 'delegate',
          approval_token: fe.approvalToken,
          token: 'bogus',
          after_seq: fe.sync.current_seq,
        })
      ).error,
    ).toBeDefined();

    const d1 = await fe.delegate();
    expect(d1.error).toBeUndefined();
    // Tickets and reclaim tokens are not interchangeable; a second delegate is a second driver.
    expect(
      (await fe.handoff({ action: 'accept', token: d1.handoff.reclaim_token })).error,
    ).toBeDefined();
    expect((await fe.handoff({ action: 'status', token: d1.handoff.ticket })).error).toBeDefined();
    expect((await fe.handoff({ action: 'reclaim', token: d1.handoff.ticket })).error).toBeDefined();
    expect((await fe.delegate()).error).toBeDefined();
    // Another seat cannot use this ticket.
    expect((await be.handoff({ action: 'accept', token: d1.handoff.ticket })).error).toBeDefined();

    const firstGuard = await connect(base);
    const g1 = await fe.handoff({ action: 'accept', token: d1.handoff.ticket }, firstGuard);
    expect(g1.error).toBeUndefined();
    expect(
      (await fe.handoff({ action: 'accept', token: d1.handoff.ticket }, await connect(base))).error,
    ).toBeDefined();
    const guard1 = new Guard(fe, firstGuard, guardToken(g1), d1.handoff.since_seq);
    expect((await guard1.wait({ timeout_seconds: 1 })).error).toBeUndefined(); // reuse did not break it

    // The guardian token is bound to its seat.
    const crossed = await call(guard1.client, 'msg_wait', {
      room: be.slug,
      participant_id: be.id,
      guard_token: guard1.token,
      after_seq: 0,
      timeout_seconds: 1,
    });
    expect(crossed.error).toBeDefined();
    expect(crossed.sync).toBeUndefined();

    // After reclaim, the old ticket and token are dead and a new generation has its own.
    expect(
      (await fe.handoff({ action: 'reclaim', token: d1.handoff.reclaim_token })).error,
    ).toBeUndefined();
    expect((await fe.handoff({ action: 'accept', token: d1.handoff.ticket })).error).toBeDefined();
    const d2 = await fe.delegate();
    expect(d2.error).toBeUndefined();
    expect(d2.handoff.generation).toBeGreaterThan(d1.handoff.generation);
    expect((await fe.handoff({ action: 'accept', token: d1.handoff.ticket })).error).toBeDefined();
    expect(isReleased(await guard1.wait({ timeout_seconds: 1 }))).toBe(true);
    const racing = await Promise.all([
      fe.handoff({ action: 'accept', token: d2.handoff.ticket }, await connect(base)),
      fe.handoff({ action: 'accept', token: d2.handoff.ticket }, await connect(base)),
    ]);
    expect(racing.filter((r) => !r.error)).toHaveLength(1);
  });

  it('lets a ticket expire after 60 seconds while the main session carries on', async () => {
    const { base } = await startHub();
    const { fe } = await scenario(base);
    const d = await fe.delegate();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 61_000);
    expect(
      (await fe.handoff({ action: 'accept', token: d.handoff.ticket }, await connect(base))).error,
    ).toBeDefined();
    vi.useRealTimers();
    expect(
      (await fe.handoff({ action: 'reclaim', token: d.handoff.reclaim_token })).error,
    ).toBeUndefined();
    expect((await fe.wait()).sync).toBeDefined();
    expect((await fe.post('still the primary')).error).toBeUndefined();
  });

  it('only supports foreground code seats in an open development stage', async () => {
    const { base } = await startHub();
    const early = await connect(base);
    const room = (await call(early, 'room_create', {
      title: 'early',
      slug: 'GRD-EARLY',
      role: 'backend',
      owner: 'backend',
      client: { name: 'a', mode: 'foreground' },
    })) as Json;
    const seat = new Agent(early, 'GRD-EARLY', room.participant_id, 'backend', room.sync);
    expect((await seat.delegate()).error).toBeDefined(); // briefing / discussion, no code stage

    const { fe, bc } = await scenario(base);
    const bgClient = await connect(base);
    const bg = (await call(bgClient, 'room_join', {
      room: fe.slug,
      role: 'app',
      owner: 'app',
      client: { name: 'a', mode: 'background' },
    })) as Json;
    const bgSeat = new Agent(bgClient, fe.slug, bg.participant_id, 'app', bg.sync);
    expect((await bgSeat.delegate()).error).toBeDefined();
    void bc;
  });
});
