import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { MEMBER_ROLLBACK_LIMIT } from '../src/domain/stages.js';
import { alice, bob, closeServices, expectAppError, makeServices, roomWithTwo } from './helpers.js';

describe('member stage rollback (design 8.3)', () => {
  let s: Services;
  beforeEach(() => {
    s = makeServices();
  });
  afterEach(() => closeServices(s));

  it('lets a non-host member move the room back with a reason, a limited number of times', async () => {
    const { host, guest } = await roomWithTwo(s);
    await s.stages.setByAgent(alice, {
      room: 'REQ-1',
      participant_id: host.participant_id,
      stage: 'finalize',
    });
    const asGuest = (
      stage: 'done' | 'finalize' | 'align' | 'discuss' | 'research' | 'briefing',
      reason?: string,
    ) =>
      s.stages.setByAgent(bob, {
        room: 'REQ-1',
        participant_id: guest.participant_id,
        stage,
        ...(reason ? { reason } : {}),
      });

    await expectAppError(asGuest('done', 'all good'), 'FORBIDDEN');
    await expectAppError(asGuest('finalize', 'stay'), 'FORBIDDEN');
    await expectAppError(asGuest('align'), 'INVALID_ARGUMENT');

    expect(await asGuest('align', 'contract misses the currency field')).toEqual({
      stage: 'align',
      previous: 'finalize',
    });
    const last = (await s.messages.list({ room: 'REQ-1' })).messages.at(-1);
    expect(last?.content).toContain('Stage changed: finalize → align');
    expect(last?.content).toContain('Reason: contract misses the currency field');
    expect(last?.content).toContain(`back ${MEMBER_ROLLBACK_LIMIT - 1} more time(s)`);
    expect(last?.mentions).toContain('@all');

    // Forward is still the host's call.
    await expectAppError(asGuest('finalize', 'fixed now'), 'FORBIDDEN');

    for (let i = 1; i < MEMBER_ROLLBACK_LIMIT; i++) {
      await asGuest(i === 1 ? 'discuss' : 'research', `problem ${i}`);
    }
    const err = await expectAppError(asGuest('briefing', 'once more'), 'LIMIT_REACHED');
    expect(err.data).toMatchObject({ limit: MEMBER_ROLLBACK_LIMIT, used: MEMBER_ROLLBACK_LIMIT });

    // The host is not limited.
    await s.stages.setByAgent(alice, {
      room: 'REQ-1',
      participant_id: host.participant_id,
      stage: 'briefing',
      reason: 'restart',
    });
    expect((await s.repo.findRoom('REQ-1'))?.stage).toBe('briefing');
  });

  it('does not let a member roll back a paused room', async () => {
    const { guest } = await roomWithTwo(s);
    const room = (await s.repo.findRoom('REQ-1'))!;
    await s.repo.updateRoom(room.id, { stage: 'discuss', status: 'paused' });
    await expectAppError(
      s.stages.setByAgent(bob, {
        room: 'REQ-1',
        participant_id: guest.participant_id,
        stage: 'research',
        reason: 'need more research',
      }),
      'ROOM_PAUSED',
    );
    expect((await s.repo.findRoom('REQ-1'))?.stage).toBe('discuss');
  });
});
