import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { formatDuration } from '../src/domain/stages.js';
import { alice, bob, closeServices, makeServices, post, roomWithTwo } from './helpers.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('waiting for a human (design 9.2)', () => {
  let s: Services;
  beforeEach(() => {
    s = makeServices({ idlePauseMs: 50, humanWaitMs: 400 });
  });
  afterEach(() => closeServices(s));

  it('a question to a role without an agent waits for a human; an offline agent does not', async () => {
    const { host, guest } = await roomWithTwo(s);
    const asked = await post(s, alice, host, host.sync, 'Is the CSV export admin-only?', {
      kind: 'question',
      mentions: ['product', 'frontend'],
    });
    const [q] = await s.questions.pending(host.room.id);
    expect(q?.waitingOn).toEqual(['product', 'frontend']);
    expect(q?.waitingOnHumans).toEqual(['product']);

    // frontend has an agent (bob), so a question only to frontend is not for a human.
    await post(s, alice, host, asked.sync, 'Which page shows the button?', {
      kind: 'question',
      mentions: ['frontend'],
    });
    expect((await s.questions.waitingOnHumans(host.room.id)).map((x) => x.message.seq)).toEqual([
      asked.seq,
    ]);
    void guest;
  });

  it('keeps the room open past the idle pause while a human answer is pending', async () => {
    const { host } = await roomWithTwo(s);
    const asked = await post(s, alice, host, host.sync, 'Admin-only?', {
      kind: 'question',
      mentions: ['product'],
    });
    await sleep(80);
    expect(await s.stages.pauseIdleRooms()).toEqual([]);
    expect((await s.repo.findRoom(host.room.id))?.status).toBe('open');

    await sleep(400);
    expect(await s.stages.pauseIdleRooms()).toHaveLength(1);
    const reason = s.stages.pauseReason((await s.repo.findRoom(host.room.id))!);
    expect(reason).toContain('waiting for a human');
    expect(reason).toContain(`seq ${asked.seq} (product)`);
  });

  it('a human reply ends the wait, so the normal idle pause applies again', async () => {
    const { host } = await roomWithTwo(s);
    const asked = await post(s, alice, host, host.sync, 'Admin-only?', {
      kind: 'question',
      mentions: ['product'],
    });
    await s.messages.postAsHuman(bob, 'REQ-1', {
      name: 'Pat',
      role: 'product',
      content: 'Yes, admins only.',
      kind: 'answer',
      reply_to_seq: asked.seq,
    });
    expect(await s.questions.waitingOnHumans(host.room.id)).toEqual([]);
    await sleep(80);
    expect(await s.stages.pauseIdleRooms()).toHaveLength(1);
  });

  it('tells the asker a human will answer, and keeps waiting agents waiting', async () => {
    const { host, guest } = await roomWithTwo(s);
    const asked = await post(s, alice, host, host.sync, 'Admin-only?', {
      kind: 'question',
      mentions: ['product'],
    });
    expect(asked.notice).toContain('No agent for "product"');
    expect(asked.notice).toContain('keep calling msg_wait');

    const chat = await post(s, alice, host, asked.sync, 'FYI product: export is slow', {
      mentions: ['product'],
    });
    expect(chat.notice).toContain('ask it as kind "question"');

    const waited = await s.messages.wait(bob, {
      room: 'REQ-1',
      participant_id: guest.participant_id,
      after_seq: chat.seq,
      timeout_seconds: 1,
    });
    expect(waited.timed_out).toBe(true);
    expect(waited.hint).toContain(`Waiting for a human to answer seq ${asked.seq} (product)`);
    expect(waited.hint).toContain('Do not stop');
  });

  it('stores the role a human speaks as and returns it as sender_role', async () => {
    const { host } = await roomWithTwo(s);
    await s.messages.postAsHuman(bob, 'REQ-1', {
      name: 'Pat',
      role: 'product',
      content: 'Hi',
      kind: 'chat',
    });
    await s.messages.postAsHuman(bob, 'REQ-1', { name: 'Sam', content: 'Hello', kind: 'chat' });
    const { messages } = await s.messages.list({ room: 'REQ-1', after_seq: 0 });
    const humans = messages.filter((m) => m.sender_type === 'human');
    expect(humans.map((m) => [m.sender, m.sender_role])).toEqual([
      ['Pat', 'product'],
      ['Sam', null],
    ]);
    expect(messages.find((m) => m.participant_id === host.participant_id)?.sender_role).toBeNull();
  });
});

describe('formatDuration', () => {
  it('prints minutes and hours', () => {
    expect(formatDuration(30 * 60_000)).toBe('30 minutes');
    expect(formatDuration(60_000)).toBe('1 minute');
    expect(formatDuration(8 * 3_600_000)).toBe('8 hours');
    expect(formatDuration(90 * 60_000)).toBe('1 hour 30 minutes');
  });
});
