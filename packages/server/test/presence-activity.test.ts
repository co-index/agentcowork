import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { alice, bob, closeServices, makeServices, post, roomWithTwo } from './helpers.js';

const IDLE_MS = 80;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('member activity: listening / working / idle (design 9.1)', () => {
  let s: Services;
  beforeEach(() => {
    s = makeServices({ idleAfterMs: IDLE_MS, waitMaxSeconds: 5 });
  });
  afterEach(() => closeServices(s));

  const activityOf = async (participantId: string) =>
    s.access.activity((await s.repo.findParticipant(participantId))!);

  it('is listening during msg_wait, working right after, idle once quiet', async () => {
    const { host, guest } = await roomWithTwo(s);
    expect(await activityOf(guest.participant_id)).toBe('working');

    const waiting = s.messages.wait(bob, {
      room: 'REQ-1',
      participant_id: guest.participant_id,
      after_seq: guest.sync.current_seq,
      timeout_seconds: 5,
    });
    await sleep(IDLE_MS + 40);
    // A suspended wait is listening, however long it lasts.
    expect(await activityOf(guest.participant_id)).toBe('listening');

    await post(s, alice, host, host.sync, 'ping @frontend', { mentions: ['frontend'] });
    const woke = await waiting;
    expect(woke.server_time).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(await activityOf(guest.participant_id)).toBe('working');

    await sleep(IDLE_MS + 40);
    expect(await activityOf(guest.participant_id)).toBe('idle');
    // msg_wait results carry it for every member, with last_seen_at.
    const view = await s.messages.wait(alice, {
      room: 'REQ-1',
      participant_id: host.participant_id,
      after_seq: 0,
      timeout_seconds: 1,
    });
    expect(view.members_status.find((m) => m.role === 'frontend')).toMatchObject({
      activity: 'idle',
      last_seen_at: expect.any(String),
    });
  });

  it('warns the sender when everyone it mentions is idle', async () => {
    const { host } = await roomWithTwo(s);
    await sleep(IDLE_MS + 40);
    const res = await post(s, alice, host, host.sync, 'frontend, which format?', {
      kind: 'question',
      mentions: ['frontend'],
    });
    expect(res.notice).toMatch(/has not called msg_wait for \d+ min/);
    expect(res.notice).toMatch(/nudge|remind/);
  });

  it('publishes recovery when a snapshot saw idle before the janitor ran', async () => {
    const { guest } = await roomWithTwo(s);
    const id = guest.participant_id;
    await s.repo.updateParticipant(id, { lastSeenAt: Date.now() - 60_000 });
    expect(await activityOf(id)).toBe('idle');
    const changes: string[] = [];
    s.bus.subscribe((e) => {
      if (e.type === 'participant.updated') changes.push(e.participantId);
    });
    await s.access.requireParticipant(bob, 'REQ-1', id);
    expect(await activityOf(id)).toBe('working');
    expect(changes).toEqual([id]);
  });

  it('publishes listening when the first wait after restart finds a stale waiting seat', async () => {
    const { guest } = await roomWithTwo(s);
    const id = guest.participant_id;
    await s.repo.updateParticipant(id, { status: 'waiting' });
    const ac = new AbortController();
    let announced = false;
    s.bus.subscribe((e) => {
      if (e.type === 'participant.updated' && e.participantId === id && s.access.isWaiting(id)) {
        announced = true;
        ac.abort();
      }
    });
    await s.messages.wait(
      bob,
      {
        room: 'REQ-1',
        participant_id: id,
        after_seq: guest.sync.current_seq,
        timeout_seconds: 1,
      },
      { signal: ac.signal },
    );
    expect(announced).toBe(true);
  });

  it('announces a member turning idle once, and again when it wakes', async () => {
    const { guest } = await roomWithTwo(s);
    const events: string[] = [];
    s.bus.subscribe((e) => {
      if (e.type === 'participant.updated' && e.participantId === guest.participant_id) {
        events.push(e.type);
      }
    });
    await sleep(IDLE_MS + 40);
    await s.access.announceIdle();
    await s.access.announceIdle();
    expect(events).toHaveLength(1);
    await s.messages.list({ room: 'REQ-1' });
    await s.access.requireParticipant(bob, 'REQ-1', guest.participant_id);
    expect(events).toHaveLength(2);
    expect(await activityOf(guest.participant_id)).toBe('working');
  });
});
