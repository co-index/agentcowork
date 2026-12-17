import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import {
  describeConflicts,
  isFastDiscussion,
  SyncConflicts,
} from '../src/services/sync-conflicts.js';
import {
  alice,
  bob,
  closeServices,
  expectAppError,
  makeServices,
  post,
  roomWithTwo,
} from './helpers.js';

/** Consecutive strict-sync failures: pacing and diagnostics (design 8.2 item 5). */
describe('sync conflict streaks', () => {
  it('suggests a jittered, capped pause from the second failure and resets on success', () => {
    let now = 0;
    const c = new SyncConflicts({ now: () => now }, () => 0.5);
    const facts = {
      code: 'STALE_CONTEXT' as const,
      missedCount: 2,
      senders: 1,
      tokenAgeMs: 90_000,
    };
    expect(c.record('p', facts)).toEqual({ conflicts_in_row: 1, missed_count: 2 });
    expect(c.record('p', facts).retry_after_ms).toBe(1000);
    expect(c.record('p', facts).retry_after_ms).toBe(2000);
    expect(c.record('p', facts).retry_after_ms).toBe(4000);
    for (let i = 0; i < 4; i++) c.record('p', facts);
    expect(c.record('p', facts).retry_after_ms).toBe(8000);
    expect(c.last('p')).toMatchObject({ inRow: 9, missedCount: 2 });
    c.succeeded('p');
    expect(c.record('p', facts).conflicts_in_row).toBe(1);
    // Failures far apart are not a streak.
    now += 11 * 60_000;
    expect(c.record('p', facts).conflicts_in_row).toBe(1);
    expect(c.last('other')).toBeUndefined();
  });

  it('jitters within ±25% so colliding members do not retry in lockstep', () => {
    const facts = { code: 'STALE_CONTEXT' as const, missedCount: 1, senders: 1, tokenAgeMs: null };
    for (const [r, expected] of [
      [0, 750],
      [1, 1250],
    ] as const) {
      const c = new SyncConflicts({ now: () => 0 }, () => r);
      c.record('p', facts);
      expect(c.record('p', facts).retry_after_ms).toBe(expected);
    }
  });

  it('tells a busy discussion apart from reusing a stale token, without content', () => {
    const busy = describeConflicts({
      code: 'STALE_CONTEXT',
      missedCount: 5,
      senders: 2,
      tokenAgeMs: 42_000,
      inRow: 3,
    });
    expect(busy).toContain('讨论较快');
    expect(busy).toContain('5 条，来自 2 位成员');
    expect(busy).toContain('约 42 秒');
    const stale = describeConflicts({
      code: 'TOKEN_INVALID',
      missedCount: 0,
      senders: 0,
      tokenAgeMs: null,
      inRow: 3,
    });
    expect(stale).toContain('过期、已用过或不匹配');
  });

  it('names stage changes and other room notices among the missed messages', () => {
    const mixed = describeConflicts({
      code: 'STALE_CONTEXT',
      missedCount: 3,
      senders: 1,
      broadcasts: 2,
      tokenAgeMs: 10_000,
      inRow: 3,
    });
    expect(mixed).toContain('3 条，来自 1 位成员，其中 2 条是阶段变化');
    const onlyStage = describeConflicts({
      code: 'STALE_CONTEXT',
      missedCount: 1,
      senders: 0,
      broadcasts: 1,
      tokenAgeMs: 5_000,
      inRow: 1,
    });
    expect(onlyStage).toContain('房间状态变化');
    expect(onlyStage).not.toContain('过期、已用过');
    expect(isFastDiscussion({ code: 'STALE_CONTEXT', missedCount: 1 })).toBe(true);
    expect(isFastDiscussion({ code: 'STALE_CONTEXT', missedCount: 0 })).toBe(false);
    expect(isFastDiscussion({ code: 'TOKEN_INVALID', missedCount: 2 })).toBe(false);
  });
});

describe('sync conflicts through msg_post', () => {
  let s: Services;
  beforeEach(() => {
    s = makeServices();
  });
  afterEach(() => closeServices(s));

  it('adds the streak to the error data and ends it on a successful post', async () => {
    const { host, guest } = await roomWithTwo(s);
    let hostSync = (
      await s.messages.wait(alice, {
        room: 'REQ-1',
        participant_id: host.participant_id,
        after_seq: 0,
        timeout_seconds: 1,
      })
    ).sync;
    let guestSync = guest.sync;
    const busy = async (text: string) => {
      const r = await post(s, alice, host, hostSync, text);
      hostSync = r.sync;
    };
    await busy('host one');
    const first = await expectAppError(post(s, bob, guest, guestSync, 'late'), 'STALE_CONTEXT');
    expect(first.data).toMatchObject({ conflicts_in_row: 1, missed_count: 1 });
    expect(first.data.retry_after_ms).toBeUndefined();
    guestSync = first.data.sync as typeof guestSync;

    await busy('host two');
    const second = await expectAppError(post(s, bob, guest, guestSync, 'late'), 'STALE_CONTEXT');
    expect(second.data).toMatchObject({ conflicts_in_row: 2, missed_count: 1 });
    expect(second.data.retry_after_ms).toBeGreaterThanOrEqual(750);
    expect(second.data.retry_after_ms).toBeLessThanOrEqual(1250);
    expect(second.message).toContain('retry_after_ms');
    expect(s.messages.conflicts.last(guest.participant_id)).toMatchObject({
      inRow: 2,
      senders: 1,
    });

    const ok = await post(s, bob, guest, second.data.sync as typeof guestSync, 'after reading');
    expect(ok.seq).toBeGreaterThan(0);
    expect(s.messages.conflicts.last(guest.participant_id)).toBeUndefined();
  });

  it('counts a stage change as missed context, but not a plain notice', async () => {
    const { guest } = await roomWithTwo(s);
    // A board update is a plain notice: it never makes the guest's post stale.
    await s.board.updateByHuman(alice, 'REQ-1', 'alice', {
      key: 'todos',
      content: 'one item',
      base_version: 0,
    });
    await s.stages.setByHuman(alice, 'REQ-1', 'Ann', 'research');
    const err = await expectAppError(post(s, bob, guest, guest.sync, 'late'), 'STALE_CONTEXT');
    expect(err.data).toMatchObject({ conflicts_in_row: 1, missed_count: 1 });
    expect(s.messages.conflicts.last(guest.participant_id)).toMatchObject({
      senders: 0,
      broadcasts: 1,
    });
  });

  it('counts a reused token as TOKEN_INVALID with no missed discussion', async () => {
    const { guest } = await roomWithTwo(s);
    const used = await post(s, bob, guest, guest.sync, 'first');
    void used;
    const err = await expectAppError(post(s, bob, guest, guest.sync, 'again'), 'TOKEN_INVALID');
    expect(err.data).toMatchObject({ conflicts_in_row: 1, missed_count: 0 });
  });
});
