import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { alice, bob, closeServices, makeServices, roomWithTwo } from './helpers.js';

let s: Services;
beforeEach(() => {
  s = makeServices({ rotateChars: 1000 });
});
afterEach(() => closeServices(s));

const WEB = { name: 'web' };
const join = (owner: string | undefined, extra: Record<string, unknown> = {}) =>
  s.rooms.join(bob, { room: 'REQ-1', role: 'frontend', owner, repo: WEB, ...extra } as never);

describe('implicit seat recovery needs the same owner (design 8.6)', () => {
  it('two owners with the same role and repo name keep their own seats', async () => {
    await s.rooms.create(alice, {
      title: 't',
      type: 'feature',
      slug: 'REQ-1',
      role: 'backend',
    } as never);
    const ann = await join('Ann');
    const bo = await join('Bo');
    expect(bo.participant_id).not.toBe(ann.participant_id);
    await s.access.markOffline([ann.participant_id, bo.participant_id]);

    const annAgain = await join(' ann ');
    expect(annAgain.participant_id).toBe(ann.participant_id);
    const stored = await s.repo.findParticipant(ann.participant_id);
    expect(stored?.owner).toBe('Ann');
    const boAgain = await join('BO');
    expect(boAgain.participant_id).toBe(bo.participant_id);
  });

  it('a stale "waiting" left by a restart is resumed; a real waiter is not', async () => {
    const { guest } = await roomWithTwo(s);
    const id = guest.participant_id;
    await s.repo.updateParticipant(id, { status: 'waiting', owner: 'Ann' });
    const again = await s.rooms.join(bob, { room: 'REQ-1', role: 'frontend', owner: 'Ann' });
    expect(again.participant_id).toBe(id);

    s.access.beginWait(id);
    await s.repo.updateParticipant(id, { status: 'waiting' });
    const other = await s.rooms.join(bob, { room: 'REQ-1', role: 'frontend', owner: 'Ann' });
    expect(other.participant_id).not.toBe(id);
    s.access.endWait(id);
  });

  it('several live candidates are not guessed: the join is refused and names them', async () => {
    await roomWithTwo(s);
    const one = await join('Ann');
    const two = await join('Ann');
    expect(two.participant_id).not.toBe(one.participant_id);
    await s.access.markOffline([one.participant_id, two.participant_id]);
    const before = (await s.repo.listParticipants((await s.repo.findRoom('REQ-1'))!.id)).length;
    const err = await join('Ann').then(
      () => undefined,
      (e: unknown) => e as { code?: string; message?: string },
    );
    expect(err?.code).toBe('INVALID_ARGUMENT');
    expect(err?.message).toContain(one.participant_id);
    expect(err?.message).toContain(two.participant_id);
    // No ghost seat was created.
    const after = (await s.repo.listParticipants((await s.repo.findRoom('REQ-1'))!.id)).length;
    expect(after).toBe(before);
    const back = await join('Ann', { participant_id: two.participant_id });
    expect(back.participant_id).toBe(two.participant_id);
  });

  it('an explicit participant_id still resumes whatever the owner says', async () => {
    await roomWithTwo(s);
    const ann = await join('Ann');
    await s.access.markOffline([ann.participant_id]);
    const back = await join('Bo', { participant_id: ann.participant_id });
    expect(back.participant_id).toBe(ann.participant_id);
  });
});

describe('rejoin keeps what the caller did not send (design 8.6)', () => {
  it('a session without handshake or client block keeps name, mode and skill_version', async () => {
    await roomWithTwo(s);
    const first = await join('Ann', {
      client: {
        name: 'cursor',
        mode: 'foreground',
        skill_version: '0.8.0',
        model: 'm1',
        mcp_client: { name: 'cursor-vscode', version: '1' },
      },
    });
    await s.access.markOffline([first.participant_id]);
    const again = await join('Ann', { client: { name: 'unknown' } });
    expect(again.participant_id).toBe(first.participant_id);
    const p = await s.repo.findParticipant(first.participant_id);
    expect(p?.client).toMatchObject({
      name: 'cursor',
      mode: 'foreground',
      skill_version: '0.8.0',
      model: 'm1',
      mcp_client: { name: 'cursor-vscode' },
    });
  });
});

describe('leave and rejoin are one critical section', () => {
  it('a host that leaves and comes back at once keeps the host role', async () => {
    const { host } = await roomWithTwo(s);
    await Promise.all([
      s.rooms.leave(alice, { room: 'REQ-1', participant_id: host.participant_id }),
      s.rooms.join(alice, {
        room: 'REQ-1',
        role: 'backend',
        participant_id: host.participant_id,
      }),
    ]);
    const p = await s.repo.findParticipant(host.participant_id);
    const room = await s.repo.findRoom('REQ-1');
    // Either order is consistent: back and host, or left and the role waiting for its return.
    if (p?.status !== 'left') expect(room?.hostParticipantId).toBe(host.participant_id);
  });

  it('leave then rejoin restores the host role', async () => {
    const { host } = await roomWithTwo(s);
    await s.rooms.leave(alice, { room: 'REQ-1', participant_id: host.participant_id });
    expect((await s.repo.findRoom('REQ-1'))?.hostParticipantId).toBeNull();
    await s.rooms.join(alice, {
      room: 'REQ-1',
      role: 'backend',
      participant_id: host.participant_id,
    });
    expect((await s.repo.findRoom('REQ-1'))?.hostParticipantId).toBe(host.participant_id);
  });
});

describe('per-member memory is released', () => {
  it('forgets meter counts when a member leaves; foreground members get no entry', async () => {
    const { guest } = await roomWithTwo(s);
    s.meter.add(guest.participant_id, 500);
    expect(s.meter.total(guest.participant_id)).toBeGreaterThanOrEqual(500);
    await s.rooms.leave(bob, { room: 'REQ-1', participant_id: guest.participant_id });
    expect(s.meter.total(guest.participant_id)).toBe(0);

    const fg = await join('Ann', { client: { name: 'claude-code', mode: 'foreground' } });
    expect(s.meter.total(fg.participant_id)).toBe(0);
  });

  it('forgets quiet and idle state on leave', async () => {
    const { guest } = await roomWithTwo(s);
    s.access.markQuiet(guest.participant_id);
    await s.rooms.leave(bob, { room: 'REQ-1', participant_id: guest.participant_id });
    const quiet = (s.access as unknown as { quietSince: Map<string, number> }).quietSince;
    expect(quiet.has(guest.participant_id)).toBe(false);
  });
});
