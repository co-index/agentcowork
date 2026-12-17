import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { alice, bob, closeServices, makeServices } from './helpers.js';

describe('discussion rooms: discuss → done, nothing to build (design 8.3)', () => {
  let s: Services;
  beforeEach(() => {
    s = makeServices();
  });
  afterEach(() => closeServices(s));

  async function room() {
    const host = await s.rooms.create(alice, {
      title: 'How do we version the API?',
      type: 'discussion',
      requirement: 'Header or path versioning for the new endpoints?',
      role: 'backend',
    });
    await s.rooms.join(bob, { room: host.room.slug, role: 'frontend' });
    return host;
  }

  it('starts in discuss with a TALK slug, and puts the question on the board', async () => {
    const host = await room();
    expect(host.room.slug).toMatch(/^TALK-/);
    expect(host.room.stage).toBe('discuss');
    const { sections } = await s.board.get({ room: host.room.slug });
    expect(sections.topic?.content).toContain('Header or path versioning');
    const first = (await s.messages.list({ room: host.room.slug })).messages.find(
      (m) => m.sender_type === 'agent',
    );
    expect(first?.content).toMatch(/^## Question to discuss/);
  });

  it('moves straight to done without a test document, with discussion guidance', async () => {
    const host = await room();
    await expect(
      s.stages.setByAgent(alice, {
        room: host.room.slug,
        participant_id: host.participant_id,
        stage: 'integrate',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await s.stages.setByAgent(alice, {
      room: host.room.slug,
      participant_id: host.participant_id,
      stage: 'done',
      allow_absent: true,
    });
    const last = (await s.messages.list({ room: host.room.slug })).messages.at(-1)!.content;
    expect(last).toContain('Stage changed: discuss → done');
    expect(last).toContain('report the conclusion (board "decisions")');
    expect(last).not.toContain('test document');
  });

  it('members joining see the discuss stage and the room rules on discussion rooms', async () => {
    const host = await room();
    const res = await s.messages.wait(bob, {
      room: host.room.slug,
      participant_id: (await s.repo.listParticipants(host.room.id)).find(
        (p) => p.role === 'frontend',
      )!.id,
      after_seq: 0,
      timeout_seconds: 1,
    });
    expect(res.stage).toBe('discuss');
    const joined = await s.rooms.join(bob, {
      room: host.room.slug,
      role: 'qa',
      display_name: 'qa·Lily',
    });
    expect(joined.rules).toContain(
      'Discussion rooms (discuss → done) have no plan or test document',
    );
  });
});
