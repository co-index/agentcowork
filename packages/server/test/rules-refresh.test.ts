import { afterEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { ROOM_RULES, RULES_VERSION } from '../src/services/rules.js';
import { alice, bob, closeServices, makeServices } from './helpers.js';

/** Updates that reach members already in a room (design 12.3). */
describe('hub updates reach members already in a room', () => {
  let s: Services;
  afterEach(() => closeServices(s));

  async function room(skillVersion?: string) {
    s = makeServices({ skillVersion, waitMaxSeconds: 1 });
    const host = await s.rooms.create(alice, {
      title: 'Rules',
      type: 'feature',
      slug: 'REQ-1',
      requirement: 'r',
      role: 'backend',
      client: { name: 'claude-code', skill_version: 'v1' },
    });
    const wait = () =>
      s.messages.wait(alice, {
        room: 'REQ-1',
        participant_id: host.participant_id,
        after_seq: 0,
        timeout_seconds: 1,
      });
    return { host, wait };
  }

  it('room_join hands out the rules with their version', async () => {
    const { host } = await room();
    expect(host.rules).toBe(ROOM_RULES);
    expect(host.rules_version).toBe(RULES_VERSION);
    expect((await s.repo.findParticipant(host.participant_id))?.rulesVersion).toBe(RULES_VERSION);
  });

  it('msg_wait sends the rules once to a member given an older version', async () => {
    const { host, wait } = await room();
    expect((await wait()).rules).toBeUndefined();

    // As if the member joined before the hub was updated.
    await s.repo.updateParticipant(host.participant_id, { rulesVersion: 'old' });
    const first = await wait();
    expect(first.rules).toBe(ROOM_RULES);
    expect(first.rules_version).toBe(RULES_VERSION);
    expect(first.hint).toContain('updated the room rules');
    const second = await wait();
    expect(second.rules).toBeUndefined();
    expect(second.hint ?? '').not.toContain('updated the room rules');

    // Members from before this column existed get them too.
    await s.repo.updateParticipant(host.participant_id, { rulesVersion: null });
    expect((await wait()).rules).toBe(ROOM_RULES);
  });

  it('a rejoin also brings the rules up to date', async () => {
    const { host, wait } = await room();
    await s.repo.updateParticipant(host.participant_id, { rulesVersion: 'old' });
    await s.rooms.join(alice, {
      room: 'REQ-1',
      role: 'backend',
      participant_id: host.participant_id,
    });
    expect((await wait()).rules).toBeUndefined();
  });

  it('msg_wait tells an outdated member about a skill update once', async () => {
    const { wait } = await room('v2');
    const first = await wait();
    expect(first.skill_update).toMatchObject({ latest: 'v2', yours: 'v1' });
    expect(first.skill_update?.hint).toContain('scripts/update.sh');
    expect((await wait()).skill_update).toBeUndefined();
  });

  it('no skill notice for an up-to-date member', async () => {
    s = makeServices({ skillVersion: 'v1', waitMaxSeconds: 1 });
    await s.rooms.create(alice, {
      title: 'Rules',
      type: 'feature',
      slug: 'REQ-1',
      requirement: 'r',
      role: 'backend',
    });
    const guest = await s.rooms.join(bob, {
      room: 'REQ-1',
      role: 'frontend',
      client: { name: 'codex', skill_version: 'v1' },
    });
    const res = await s.messages.wait(bob, {
      room: 'REQ-1',
      participant_id: guest.participant_id,
      after_seq: 0,
      timeout_seconds: 1,
    });
    expect(res.skill_update).toBeUndefined();
  });
});
