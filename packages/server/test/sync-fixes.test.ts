import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { RULES_VERSION } from '../src/services/rules.js';
import {
  alice,
  bob,
  closeServices,
  expectAppError,
  makeServices,
  post,
  roomWithTwo,
} from './helpers.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function sync(s: Services, who: typeof alice, id: string, afterSeq: number) {
  return (await s.messages.wait(who, { room: 'REQ-1', participant_id: id, after_seq: afterSeq }))
    .sync;
}

describe('sync fixes', () => {
  let s: Services;
  beforeEach(() => {
    s = makeServices({ idlePauseMs: 50 });
  });
  afterEach(() => closeServices(s));

  it('TOKEN_INVALID never trusts an inflated expected_last_seq', async () => {
    const { host, guest } = await roomWithTwo(s);
    let hostSync = await sync(s, alice, host.participant_id, host.sync.current_seq);
    const seqs: number[] = [];
    for (const text of ['one', 'two', 'three']) {
      const r = await post(s, alice, host, hostSync, text);
      seqs.push(r.seq);
      hostSync = r.sync;
    }
    const err = await expectAppError(
      post(s, bob, guest, { current_seq: seqs[2]!, reply_token: 'rt_bogus' }, 'x'),
      'TOKEN_INVALID',
    );
    const missed = err.data.missed_messages as { content: string }[];
    expect(missed.map((m) => m.content)).toEqual(['one', 'two', 'three']);
    expect((err.data.sync as { current_seq: number }).current_seq).toBe(seqs[2]);
  });

  it('strict sync looks past a first page made only of notices', async () => {
    const { host, guest } = await roomWithTwo(s);
    const hostSync = await sync(s, alice, host.participant_id, host.sync.current_seq);
    const room = (await s.repo.findRoom('REQ-1'))!;
    for (let i = 0; i < 60; i++) await s.thread.system(room.id, `notice ${i}`);
    await post(s, alice, host, hostSync, 'real discussion');
    const err = await expectAppError(post(s, bob, guest, guest.sync, 'late'), 'STALE_CONTEXT');
    const missed = err.data.missed_messages as { content: string }[];
    // The first page holds notices only; the real message comes on the next call.
    expect(err.data.has_more).toBe(true);
    expect(missed.length).toBeGreaterThan(0);
  });

  it('msg_wait returns at once when the backlog has more pages', async () => {
    const { host, guest } = await roomWithTwo(s);
    const room = (await s.repo.findRoom('REQ-1'))!;
    for (let i = 0; i < 60; i++) await s.thread.system(room.id, `notice ${i}`);
    const hostSync = await sync(s, alice, host.participant_id, host.sync.current_seq);
    await post(s, alice, host, hostSync, '@frontend look', { mentions: ['frontend'] });
    const t0 = Date.now();
    const res = await s.messages.wait(bob, {
      room: 'REQ-1',
      participant_id: guest.participant_id,
      after_seq: guest.sync.current_seq,
      only_when_mentioned: true,
      timeout_seconds: 2,
    });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(res.has_more).toBe(true);
    expect(res.timed_out).toBe(false);
  });

  it('a cancelled msg_wait delivers nothing', async () => {
    const { guest } = await roomWithTwo(s);
    await s.repo.updateParticipant(guest.participant_id, { rulesVersion: 'old' });
    const before = (await s.repo.findParticipant(guest.participant_id))!.lastSeenSeq;
    const ac = new AbortController();
    const waiting = s.messages.wait(
      bob,
      { room: 'REQ-1', participant_id: guest.participant_id, after_seq: guest.sync.current_seq },
      { signal: ac.signal },
    );
    await sleep(20);
    ac.abort();
    const res = await waiting;
    expect(res.rules).toBeUndefined();
    const after = (await s.repo.findParticipant(guest.participant_id))!;
    expect(after.rulesVersion).toBe('old');
    expect(after.lastSeenSeq).toBe(before);

    const next = await s.messages.wait(bob, {
      room: 'REQ-1',
      participant_id: guest.participant_id,
      after_seq: guest.sync.current_seq,
      timeout_seconds: 1,
    });
    expect(next.rules_version).toBe(RULES_VERSION);
    expect(next.rules).toBeDefined();
  });

  it('a failed agent post does not lift an idle pause', async () => {
    const { guest } = await roomWithTwo(s);
    await sleep(80);
    expect(await s.stages.pauseIdleRooms()).toHaveLength(1);
    // The pause message is new context; read it first.
    const fresh = await sync(s, bob, guest.participant_id, guest.sync.current_seq);
    await expectAppError(
      post(s, bob, guest, { current_seq: fresh.current_seq, reply_token: 'rt_bogus' }, 'x'),
      'TOKEN_INVALID',
    );
    expect((await s.repo.findRoom('REQ-1'))?.status).toBe('paused');
    // A valid post still lifts it.
    const again = await sync(s, bob, guest.participant_id, fresh.current_seq);
    await post(s, bob, guest, again, 'back');
    expect((await s.repo.findRoom('REQ-1'))?.status).toBe('open');
  });

  it('a failed human post does not resume a paused room', async () => {
    await roomWithTwo(s);
    await s.stages.pauseByHuman(bob, 'REQ-1', 'PM');
    await expectAppError(
      s.messages.postAsHuman(bob, 'REQ-1', {
        name: 'PM',
        content: 'hi',
        kind: 'chat',
        reply_to_seq: 9999,
      } as never),
      'INVALID_ARGUMENT',
    );
    expect((await s.repo.findRoom('REQ-1'))?.status).toBe('paused');
    await s.messages.postAsHuman(bob, 'REQ-1', {
      name: 'PM',
      content: 'hi',
      kind: 'chat',
    } as never);
    expect((await s.repo.findRoom('REQ-1'))?.status).toBe('open');
  });
});
