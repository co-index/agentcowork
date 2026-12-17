import { afterEach, describe, expect, it } from 'vitest';
import { closeServices, makeServices, alice } from './helpers.js';
import type { Services } from '../src/app.js';

describe('skill_update on join', () => {
  let s: Services;
  afterEach(() => closeServices(s));

  const create = (
    skillVersion: string | undefined,
    client?: { name: string; skill_version?: string },
  ) => {
    s = makeServices({ skillVersion });
    return s.rooms.create(alice, {
      title: 'T',
      type: 'feature',
      slug: 'REQ-1',
      requirement: 'r',
      role: 'backend',
      ...(client ? { client } : {}),
    });
  };

  it('flags a skill with an older version', async () => {
    const r = await create('v2', { name: 'claude-code', skill_version: 'v1' });
    expect(r.skill_update).toMatchObject({ latest: 'v2', yours: 'v1' });
    expect(r.skill_update?.hint).toContain('scripts/update.sh');
  });

  it.each(['grok', 'Grok Build', 'grok-shell-agentcowork', 'grok-cli'])(
    'updates %s skills',
    async (name) => {
      expect((await create('v2', { name, skill_version: 'v1' })).skill_update).toMatchObject({
        latest: 'v2',
        yours: 'v1',
      });
    },
  );

  it('does not match a Grok model name as a client', async () => {
    expect((await create('v2', { name: 'grok-4' })).skill_update).toBeUndefined();
  });

  it('flags an old DeepSeek Harness skill too', async () => {
    const r = await create('v2', { name: 'dsh', skill_version: 'v1' });
    expect(r.skill_update).toMatchObject({ latest: 'v2', yours: 'v1' });
  });

  it('flags an old pi skill, but not a client merely starting with "pi"', async () => {
    const r = await create('v2', { name: 'pi', skill_version: 'v1' });
    expect(r.skill_update).toMatchObject({ latest: 'v2', yours: 'v1' });
    expect(
      (await create('v2', { name: 'pidgin', skill_version: 'v1' })).skill_update,
    ).toBeUndefined();
  });

  it('flags a skill that predates auto-update', async () => {
    const r = await create('v2', { name: 'Codex' });
    expect(r.skill_update).toMatchObject({ latest: 'v2', yours: null });
    expect(r.skill_update?.hint).toContain('#/connect');
  });

  it('stays quiet when up to date, for other clients, the web seat and without a hub version', async () => {
    expect(
      (await create('v2', { name: 'cursor-agent', skill_version: 'v2' })).skill_update,
    ).toBeUndefined();
    await closeServices(s);
    expect((await create('v2', { name: 'gemini-cli' })).skill_update).toBeUndefined();
    await closeServices(s);
    expect((await create('v2', { name: 'web' })).skill_update).toBeUndefined();
    await closeServices(s);
    expect((await create('v2')).skill_update).toBeUndefined();
    await closeServices(s);
    expect((await create(undefined, { name: 'claude-code' })).skill_update).toBeUndefined();
  });

  it('is also returned by join and resume', async () => {
    await create('v2', { name: 'claude-code', skill_version: 'v2' });
    const guest = await s.rooms.join(
      { userId: 'u_bob', name: 'bob', scope: 'personal' },
      { room: 'REQ-1', role: 'frontend', client: { name: 'antigravity', skill_version: 'v1' } },
    );
    expect(guest.skill_update?.yours).toBe('v1');
    const again = await s.rooms.join(
      { userId: 'u_bob', name: 'bob', scope: 'personal' },
      {
        room: 'REQ-1',
        role: 'frontend',
        participant_id: guest.participant_id,
        client: { name: 'antigravity', skill_version: 'v2' },
      },
    );
    expect(again.resumed).toBeDefined();
    expect(again.skill_update).toBeUndefined();
  });
});
