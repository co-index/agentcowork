import { FEATURE_STAGES } from '@agentcowork/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import {
  alice,
  bob,
  closeServices,
  expectAppError,
  makeServices,
  post,
  roomWithTwo,
} from './helpers.js';

describe('integrate stage and the required test document (design 8.3)', () => {
  let s: Services;
  beforeEach(() => {
    s = makeServices({ idlePauseMs: 50 });
  });
  afterEach(() => closeServices(s));

  const asHost = (host: { participant_id: string }, stage: 'integrate' | 'done' | 'finalize') =>
    s.stages.setByAgent(alice, { room: 'REQ-1', participant_id: host.participant_id, stage });

  const writeTestPlan = (host: { participant_id: string }, content: string, base = 0) =>
    s.board.updateByAgent(alice, {
      room: 'REQ-1',
      participant_id: host.participant_id,
      key: 'test_plan',
      content,
      base_version: base,
    });

  it('feature rooms integrate between finalize and done', () => {
    expect(FEATURE_STAGES.slice(-3)).toEqual(['finalize', 'integrate', 'done']);
  });

  it('refuses integrate and done without test_plan, for the host agent', async () => {
    const { host } = await roomWithTwo(s);
    await asHost(host, 'finalize');
    const err = await expectAppError(asHost(host, 'integrate'), 'BOARD_INCOMPLETE');
    expect(err.data).toMatchObject({ missing: ['test_plan'] });
    expect(err.message).toContain('host');
    await expectAppError(asHost(host, 'done'), 'BOARD_INCOMPLETE');
    // An empty section does not count.
    await writeTestPlan(host, '   ');
    await expectAppError(asHost(host, 'integrate'), 'BOARD_INCOMPLETE');

    await writeTestPlan(host, '## Cases\n- FE+BE: export 10k orders as CSV', 1);
    await asHost(host, 'integrate');
    const last = (await s.messages.list({ room: 'REQ-1' })).messages.at(-1);
    expect(last?.content).toContain('Stage changed: finalize → integrate');
    expect(last?.content).toMatch(/Implementation: pending" so you stay in the room/);
    await asHost(host, 'done');
  });

  it('does not check before the verification stage or when moving back', async () => {
    const { host } = await roomWithTwo(s);
    await asHost(host, 'finalize');
    await s.repo.updateRoom((await s.repo.findRoom('REQ-1'))!.id, { stage: 'done' });
    await asHost(host, 'finalize');
    expect((await s.repo.findRoom('REQ-1'))?.stage).toBe('finalize');
  });

  it('lets a human skip the test document only explicitly', async () => {
    await roomWithTwo(s);
    await expectAppError(s.stages.setByHuman(bob, 'REQ-1', 'PM', 'done'), 'BOARD_INCOMPLETE');
    await s.stages.setByHuman(bob, 'REQ-1', 'PM', 'done', { allowIncomplete: true });
    expect((await s.repo.findRoom('REQ-1'))?.stage).toBe('done');
  });

  it('bug rooms need it before verify', async () => {
    const host = await s.rooms.create(alice, {
      title: 'Checkout 500',
      type: 'bug',
      slug: 'BUG-1',
      requirement: 'POST /checkout returns 500',
      role: 'backend',
    });
    const to = (stage: 'fix' | 'verify') =>
      s.stages.setByAgent(alice, { room: 'BUG-1', participant_id: host.participant_id, stage });
    await to('fix');
    await expectAppError(to('verify'), 'BOARD_INCOMPLETE');
  });

  it('a member coming back resumes a room paused for idleness, not one paused by a human', async () => {
    const { host, guest } = await roomWithTwo(s);
    await new Promise((r) => setTimeout(r, 80));
    expect(await s.stages.pauseIdleRooms()).toHaveLength(1);

    const back = await s.rooms.join(bob, {
      room: 'REQ-1',
      role: 'frontend',
      participant_id: guest.participant_id,
    });
    expect(back.room.status).toBe('open');
    expect((await s.messages.list({ room: 'REQ-1' })).messages.at(-1)?.content).toMatch(
      /Room resumed: .* is back/,
    );

    await s.stages.pauseByHuman(bob, 'REQ-1', 'PM');
    const again = await s.rooms.join(alice, {
      room: 'REQ-1',
      role: 'backend',
      participant_id: host.participant_id,
    });
    expect(again.room.status).toBe('paused');
  });

  it('members keep waiting in a room paused for idleness, and an agent posting resumes it', async () => {
    const { host, guest } = await roomWithTwo(s);
    await new Promise((r) => setTimeout(r, 80));
    expect(await s.stages.pauseIdleRooms()).toHaveLength(1);
    const notice = (await s.messages.list({ room: 'REQ-1' })).messages.at(-1)!.content;
    expect(notice).toContain('Agents: do not stop; keep calling msg_wait');

    // msg_wait blocks instead of returning at once, and says why.
    const t0 = Date.now();
    const waited = await s.messages.wait(bob, {
      room: 'REQ-1',
      participant_id: guest.participant_id,
      after_seq: await s.repo.currentSeq(host.room.id),
      timeout_seconds: 1,
    });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
    expect(waited.room_status).toBe('paused');
    expect(waited.pause_kind).toBe('idle');
    expect(waited.hint).toContain('Do not stop');

    // Posting lifts the pause without making the poster's own context stale.
    await post(s, bob, guest, waited.sync, 'Back with an answer.');
    const room = await s.repo.findRoom(host.room.id);
    expect(room?.status).toBe('open');

    // A human pause still sends members away at once.
    await s.stages.pauseByHuman(alice, 'REQ-1', 'PM');
    const t1 = Date.now();
    const stopped = await s.messages.wait(bob, {
      room: 'REQ-1',
      participant_id: guest.participant_id,
      after_seq: 0,
      timeout_seconds: 1,
    });
    expect(Date.now() - t1).toBeLessThan(800);
    expect(stopped.pause_kind).toBe('human');
    expect(stopped.hint).toContain('Stop calling msg_wait');
  });
});
