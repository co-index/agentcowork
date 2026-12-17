import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import {
  alice,
  bob,
  carol,
  closeServices,
  expectAppError,
  makeServices,
  roomWithTwo,
} from './helpers.js';

// Long enough that a loaded CI machine never makes an active host look idle between two
// calls, short enough to keep the test quick (it sleeps past it once).
const IDLE_MS = 400;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('host transfer (design 8.7)', () => {
  let s: Services;
  beforeEach(() => {
    s = makeServices({ idleAfterMs: IDLE_MS });
  });
  afterEach(() => closeServices(s));

  const hostOf = async () => (await s.repo.findRoom('REQ-1'))?.hostParticipantId ?? null;
  const lastMessage = async () => (await s.messages.list({ room: 'REQ-1' })).messages.at(-1);

  it('the host hands over by participant_id or handle; the new host can move stages', async () => {
    const { host, guest } = await roomWithTwo(s);
    const res = await s.rooms.transferHostByAgent(alice, {
      room: 'REQ-1',
      participant_id: host.participant_id,
      to: guest.handle,
    });
    expect(res).toMatchObject({
      host: { participant_id: guest.participant_id },
      previous: host.participant_id,
    });
    expect(await hostOf()).toBe(guest.participant_id);
    const msg = await lastMessage();
    expect(msg?.content).toMatch(/Host is now .* \(was .*\), set by/);
    expect(msg?.mentions).toContain('@all');

    // Roles swapped: the old host is now an ordinary member.
    await s.stages.setByAgent(bob, {
      room: 'REQ-1',
      participant_id: guest.participant_id,
      stage: 'research',
    });
    await expectAppError(
      s.stages.setByAgent(alice, {
        room: 'REQ-1',
        participant_id: host.participant_id,
        stage: 'discuss',
      }),
      'FORBIDDEN',
    );
  });

  it('a member cannot take over from an active host, nor appoint someone else', async () => {
    const { guest } = await roomWithTwo(s);
    const app = await s.rooms.join(carol, { room: 'REQ-1', role: 'app' });
    const err = await expectAppError(
      s.rooms.transferHostByAgent(bob, {
        room: 'REQ-1',
        participant_id: guest.participant_id,
        to: guest.participant_id,
        reason: 'I want it',
      }),
      'FORBIDDEN',
    );
    expect(err.message).toMatch(/still active/);

    await sleep(IDLE_MS + 100);
    // The host is idle now: bob may take over himself, with a reason, but not hand it to carol.
    await s.access.requireParticipant(bob, 'REQ-1', guest.participant_id);
    await expectAppError(
      s.rooms.transferHostByAgent(bob, {
        room: 'REQ-1',
        participant_id: guest.participant_id,
        to: app.participant_id,
        reason: 'host idle',
      }),
      'FORBIDDEN',
    );
    await expectAppError(
      s.rooms.transferHostByAgent(bob, {
        room: 'REQ-1',
        participant_id: guest.participant_id,
        to: guest.participant_id,
      }),
      'INVALID_ARGUMENT',
    );
    await s.rooms.transferHostByAgent(bob, {
      room: 'REQ-1',
      participant_id: guest.participant_id,
      to: guest.participant_id,
      reason: 'host session ended; the room is stuck in discuss',
    });
    expect(await hostOf()).toBe(guest.participant_id);
    expect((await lastMessage())?.content).toContain('Reason: host session ended');
  });

  it('a host leaving clears the host, or passes it with next_host; rejoining does not restore it', async () => {
    const { host, guest } = await roomWithTwo(s);
    await s.rooms.leave(alice, { room: 'REQ-1', participant_id: host.participant_id });
    expect(await hostOf()).toBeNull();
    expect((await lastMessage())?.content).toMatch(/no host now.*take over with host_transfer/s);

    // Anyone may take over a room without a host, right away.
    await s.rooms.transferHostByAgent(bob, {
      room: 'REQ-1',
      participant_id: guest.participant_id,
      to: guest.participant_id,
      reason: 'no host',
    });
    // The old host comes back with its id: an ordinary member now.
    await s.rooms.join(alice, {
      room: 'REQ-1',
      role: 'backend',
      participant_id: host.participant_id,
    });
    expect(await hostOf()).toBe(guest.participant_id);

    await s.rooms.leave(bob, {
      room: 'REQ-1',
      participant_id: guest.participant_id,
      next_host: host.participant_id,
    });
    expect(await hostOf()).toBe(host.participant_id);
  });

  it('humans pick any present member on the Web; removing the host clears it', async () => {
    const { host, guest } = await roomWithTwo(s);
    await s.rooms.transferHostByHuman(carol, 'REQ-1', 'PM', guest.participant_id);
    expect(await hostOf()).toBe(guest.participant_id);
    expect((await lastMessage())?.content).toContain('PM (human)');
    await expectAppError(s.rooms.transferHostByHuman(carol, 'REQ-1', 'PM', 'nobody'), 'NOT_FOUND');

    await s.rooms.removeByHuman(carol, 'REQ-1', guest.participant_id, 'PM');
    expect(await hostOf()).toBeNull();
    // Removed by a human: coming back with the old id does not make it host again.
    await s.rooms.join(bob, {
      room: 'REQ-1',
      role: 'frontend',
      participant_id: guest.participant_id,
    });
    expect(await hostOf()).toBeNull();
    void host;
  });
});
