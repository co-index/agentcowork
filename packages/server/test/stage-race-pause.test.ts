import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { alice, bob, closeServices, expectAppError, makeServices, roomWithTwo } from './helpers.js';

describe('stage_set races and human pause', () => {
  let s: Services;
  beforeEach(() => {
    s = makeServices();
  });
  afterEach(() => closeServices(s));

  it('a stage_set queued behind a close does not reopen the room', async () => {
    const { host } = await roomWithTwo(s);
    const room = (await s.repo.findRoom('REQ-1'))!;
    let release!: () => void;
    const held = s.thread.lock(room.id, () => new Promise<void>((r) => (release = r)));
    // The close queues first, then stage_set, which already passed its pre-lock checks.
    const close = s.rooms.closeByHuman(alice, 'REQ-1', 'alice');
    const set = s.stages.setByAgent(alice, {
      room: 'REQ-1',
      participant_id: host.participant_id,
      stage: 'research',
    });
    await new Promise((r) => setTimeout(r, 10));
    release();
    await held;
    const [, setResult] = await Promise.allSettled([close, set]);
    expect(setResult.status).toBe('rejected');
    expect((await s.repo.findRoom('REQ-1'))!.status).toBe('closed');
  });

  it('refuses stage_set once the room is closed, even if it was checked earlier', async () => {
    const { host } = await roomWithTwo(s);
    const room = (await s.repo.findRoom('REQ-1'))!;
    await s.rooms.closeByHuman(alice, 'REQ-1', 'alice');
    // A caller holding the pre-close room object, as a queued call would.
    await expectAppError(
      s.stages.set(
        { kind: 'human', principal: alice, name: 'alice' },
        { ...room, status: 'open' },
        'research',
      ),
      'ROOM_CLOSED',
    );
    expect((await s.repo.findRoom('REQ-1'))!.status).toBe('closed');
    void host;
  });

  it('refuses stage_set from a member that left while the call waited', async () => {
    const { guest } = await roomWithTwo(s);
    const room = (await s.repo.findRoom('REQ-1'))!;
    const member = (await s.repo.findParticipant(guest.participant_id))!;
    await s.repo.updateParticipant(member.id, { status: 'left' });
    await expectAppError(
      s.stages.set({ kind: 'agent', principal: bob, participant: member }, room, 'briefing', {
        reason: 'x',
      }),
      'NOT_A_PARTICIPANT',
    );
  });

  describe('human pause', () => {
    it('upgrades an idle pause so a later join or post does not resume it', async () => {
      const { host } = await roomWithTwo(s);
      const room = (await s.repo.findRoom('REQ-1'))!;
      await s.thread.lock(room.id, async () => {
        await (
          s.stages as unknown as {
            pauseLocked(r: typeof room, why: string, k: 'idle'): Promise<void>;
          }
        ).pauseLocked(room, 'quiet', 'idle');
      });
      expect(s.stages.pauseKind((await s.repo.findRoom('REQ-1'))!)).toBe('idle');
      await s.stages.pauseByHuman(alice, 'REQ-1', 'alice');
      const paused = (await s.repo.findRoom('REQ-1'))!;
      expect(s.stages.pauseKind(paused)).toBe('human');
      expect(s.stages.pauseReason(paused)).toBe('paused by alice');
      expect(await s.stages.resumeIdleOnReturn(room.id, 'bob')).toBe(false);
      // Repeating it is idempotent: no second notice.
      const before = await s.repo.currentSeq(room.id);
      await s.stages.pauseByHuman(alice, 'REQ-1', 'alice');
      expect(await s.repo.currentSeq(room.id)).toBe(before);
      void host;
    });
  });
});
