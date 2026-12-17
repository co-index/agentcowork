import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { alice, bob, closeServices, expectAppError, makeServices, roomWithTwo } from './helpers.js';

// Reopening a closed room (design 8.5): it comes back paused, with members, host and thread kept.
describe('reopen a closed room', () => {
  let s: Services;
  beforeEach(() => {
    s = makeServices();
  });
  afterEach(() => closeServices(s));

  const lastMessage = async () => {
    const page = await s.messages.list({ room: 'REQ-1', after_seq: 0, limit: 200 });
    return page.messages.at(-1)!;
  };

  it('comes back as a human pause and keeps the host', async () => {
    const { host } = await roomWithTwo(s);
    await s.rooms.closeByHuman(alice, 'REQ-1', 'alice');
    expect((await s.repo.findRoom('REQ-1'))!.closedAt).not.toBeNull();

    expect(await s.rooms.reopenByHuman(alice, 'REQ-1', 'Ann')).toEqual({ status: 'paused' });
    const room = (await s.repo.findRoom('REQ-1'))!;
    expect(room.status).toBe('paused');
    expect(room.closedAt).toBeNull();
    expect(room.settings).toMatchObject({ pauseKind: 'human', pauseReason: 'reopened by Ann' });
    expect(room.hostParticipantId).toBe(host.participant_id);
    const notice = await lastMessage();
    expect(notice.kind).toBe('system');
    expect(notice.content).toContain('Room reopened by Ann');
    expect(notice.content).toContain('participant_id');
  });

  it('lets a member rejoin with its seat, and stays paused until a human resumes', async () => {
    const { guest } = await roomWithTwo(s);
    await s.rooms.closeByHuman(alice, 'REQ-1', 'alice');
    await expectAppError(
      s.rooms.join(bob, { room: 'REQ-1', role: 'frontend', participant_id: guest.participant_id }),
      'ROOM_CLOSED',
    );

    await s.rooms.reopenByHuman(alice, 'REQ-1', 'Ann');
    const back = await s.rooms.join(bob, {
      room: 'REQ-1',
      role: 'frontend',
      participant_id: guest.participant_id,
    });
    expect(back.participant_id).toBe(guest.participant_id);
    // A human pause is not lifted by a member coming back.
    expect((await s.repo.findRoom('REQ-1'))!.status).toBe('paused');

    expect(await s.stages.resumeByHuman(alice, 'REQ-1', 'Ann')).toEqual({ status: 'open' });
    expect((await s.repo.findRoom('REQ-1'))!.status).toBe('open');
  });

  it('is a no-op for open and paused rooms', async () => {
    await roomWithTwo(s);
    const before = (await lastMessage()).seq;
    expect(await s.rooms.reopenByHuman(alice, 'REQ-1', 'Ann')).toEqual({ status: 'open' });
    await s.stages.pauseByHuman(alice, 'REQ-1', 'Ann');
    const paused = (await lastMessage()).seq;
    expect(paused).toBeGreaterThan(before);
    expect(await s.rooms.reopenByHuman(alice, 'REQ-1', 'Ann')).toEqual({ status: 'paused' });
    expect((await lastMessage()).seq).toBe(paused);
  });

  it('refuses archived rooms', async () => {
    await roomWithTwo(s);
    const room = (await s.repo.findRoom('REQ-1'))!;
    await s.repo.updateRoom(room.id, { status: 'archived' });
    await expectAppError(s.rooms.reopenByHuman(alice, 'REQ-1', 'Ann'), 'ROOM_CLOSED');
  });

  it('answers NOT_FOUND for an unknown room', async () => {
    await expectAppError(s.rooms.reopenByHuman(alice, 'NOPE', 'Ann'), 'NOT_FOUND');
  });
});
