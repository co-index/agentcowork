import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import {
  alice,
  bob,
  carol,
  closeServices,
  expectAppError,
  makeServices,
  post,
  roomWithTwo,
} from './helpers.js';

describe('asking a member to leave (design 8.5)', () => {
  let s: Services;
  beforeEach(() => {
    s = makeServices({ waitMaxSeconds: 5 });
  });
  afterEach(() => closeServices(s));

  it('removes a member that is listening right now, wakes only it, and tells it to stop', async () => {
    const { host, guest } = await roomWithTwo(s);
    const app = await s.rooms.join(carol, { room: 'REQ-1', role: 'app' });
    const t0 = Date.now();
    const guestWait = s.messages.wait(bob, {
      room: 'REQ-1',
      participant_id: guest.participant_id,
      after_seq: guest.sync.current_seq + 1,
      timeout_seconds: 5,
    });
    const appWait = s.messages.wait(carol, {
      room: 'REQ-1',
      participant_id: app.participant_id,
      after_seq: app.sync.current_seq,
      timeout_seconds: 1,
    });
    await new Promise((r) => setTimeout(r, 50));
    await s.rooms.removeByHuman(alice, 'REQ-1', guest.participant_id, 'PM');

    const woke = await guestWait;
    expect(Date.now() - t0).toBeLessThan(3000); // woken by the removal, not the 5 s timeout
    expect(woke.hint).toMatch(/^"Removed by PM \(human\)\." Stop/);
    expect(woke.hint).toMatch(/participant_id/);
    // Other members are not woken by it.
    expect((await appWait).timed_out).toBe(true);

    // Any further call says the same, instead of "call room_join".
    const err = await expectAppError(
      post(s, bob, guest, woke.sync, 'still here?'),
      'NOT_A_PARTICIPANT',
    );
    expect(err.message).toMatch(/Removed by PM .*do not room_join again on your own/);
    await expectAppError(
      s.messages.wait(bob, {
        room: 'REQ-1',
        participant_id: guest.participant_id,
        after_seq: 0,
        timeout_seconds: 1,
      }),
      'NOT_A_PARTICIPANT',
    );
    void host;
  });

  it('removes members in any state, and they come back with their participant_id', async () => {
    const { host, guest } = await roomWithTwo(s);
    await s.rooms.removeByHuman(alice, 'REQ-1', guest.participant_id, 'PM');
    const back = await s.rooms.join(bob, {
      room: 'REQ-1',
      role: 'frontend',
      participant_id: guest.participant_id,
    });
    expect(back.participant_id).toBe(guest.participant_id);
    expect(back.members.some((m) => m.participant_id === guest.participant_id)).toBe(true);
    // Back to normal: its calls work, and leaving normally is not reported as removed.
    await post(s, bob, guest, back.sync, 'back again');
    await s.rooms.leave(bob, { room: 'REQ-1', participant_id: guest.participant_id });
    const err = await expectAppError(
      s.messages.wait(bob, {
        room: 'REQ-1',
        participant_id: guest.participant_id,
        after_seq: 0,
        timeout_seconds: 1,
      }),
      'NOT_A_PARTICIPANT',
    );
    expect(err.message).not.toMatch(/Removed by/);
    // The host (online) can be removed too.
    await s.rooms.removeByHuman(alice, 'REQ-1', host.participant_id, 'PM');
    expect((await s.repo.findRoom('REQ-1'))?.hostParticipantId).toBeNull();
  });

  it('the host removes a member with member_remove; others may not', async () => {
    const { host, guest } = await roomWithTwo(s);
    const app = await s.rooms.join(carol, { room: 'REQ-1', role: 'app' });
    // Not the host.
    await expectAppError(
      s.rooms.removeByHost(bob, {
        room: 'REQ-1',
        participant_id: guest.participant_id,
        target: app.participant_id,
        reason: 'x',
      }),
      'FORBIDDEN',
    );
    // Not yourself, and only members that exist.
    await expectAppError(
      s.rooms.removeByHost(alice, {
        room: 'REQ-1',
        participant_id: host.participant_id,
        target: host.participant_id,
        reason: 'x',
      }),
      'INVALID_ARGUMENT',
    );
    await expectAppError(
      s.rooms.removeByHost(alice, {
        room: 'REQ-1',
        participant_id: host.participant_id,
        target: 'nobody',
        reason: 'x',
      }),
      'NOT_FOUND',
    );
    // By handle, with the reason in the room and in the member's notice.
    await s.rooms.removeByHost(alice, {
      room: 'REQ-1',
      participant_id: host.participant_id,
      target: app.handle,
      reason: 'joined by mistake; App is out of scope',
    });
    const removed = await s.repo.findParticipant(app.participant_id);
    expect(removed?.status).toBe('left');
    const { messages } = await s.messages.list({ room: 'REQ-1' });
    expect(messages.at(-1)?.content).toContain(
      'was removed by backend·alice (joined by mistake; App is out of scope)',
    );
    const err = await expectAppError(
      s.messages.wait(carol, {
        room: 'REQ-1',
        participant_id: app.participant_id,
        after_seq: 0,
        timeout_seconds: 1,
      }),
      'NOT_A_PARTICIPANT',
    );
    expect(err.message).toContain('Stop: do not post or wait any more');
    expect(err.message).toContain('Reason: joined by mistake');
  });
});
