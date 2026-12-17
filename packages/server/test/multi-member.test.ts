import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { alice, bob, closeServices, makeServices, post } from './helpers.js';

const host = { userId: 'u_host', name: 'host', scope: 'personal' as const };

describe('several members per role (design 8.6)', () => {
  let s: Services;
  beforeEach(() => {
    s = makeServices();
  });
  afterEach(() => closeServices(s));

  async function room() {
    const lead = await s.rooms.create(alice, {
      title: 'Refresh token',
      type: 'feature',
      slug: 'REQ-1',
      requirement: 'Rotate refresh tokens',
      role: 'backend',
      repo: { name: 'account-service', worktree: '/w/account' },
    });
    // In Host mode every agent shares one user: names and handles must still differ.
    const join = (role: string, name: string, extra: Record<string, unknown> = {}) =>
      s.rooms.join(host, {
        room: 'REQ-1',
        role: role as 'frontend',
        repo: { name, worktree: `/w/${name}` },
        ...extra,
      });
    const web = await join('frontend', 'admin-web');
    const mall = await join('frontend', 'Mall.Web');
    const gateway = await join('backend', 'gateway');
    return { lead, web, mall, gateway };
  }

  it('gives each member its own handle and display name', async () => {
    const { lead, web, mall, gateway } = await room();
    expect([lead.handle, web.handle, mall.handle, gateway.handle]).toEqual([
      'backend',
      'frontend',
      'frontend.mall-web',
      'backend.gateway',
    ]);
    const names = web.members.map((m) => m.display_name);
    expect(new Set(names).size).toBe(names.length);
    expect(mall.members.find((m) => m.participant_id === mall.participant_id)?.handle).toBe(
      'frontend.mall-web',
    );
  });

  it('lets two repos of a role keep separate board sections', async () => {
    const { web, mall } = await room();
    for (const m of [web, mall]) {
      await s.board.updateByAgent(host, {
        room: 'REQ-1',
        participant_id: m.participant_id,
        key: `plan.${m.handle}`,
        content: `plan of ${m.handle}`,
        base_version: 0,
      });
    }
    const { sections } = await s.board.get({ room: 'REQ-1' });
    expect(sections['plan.frontend']?.content).toBe('plan of frontend');
    expect(sections['plan.frontend.mall-web']?.content).toBe('plan of frontend.mall-web');
  });

  it('a question to a role needs every member of it; a handle only that member', async () => {
    const { lead, web, mall } = await room();
    const pending = async () =>
      (await s.questions.pending(lead.room.id)).map((q) => ({
        seq: q.message.seq,
        owedBy: q.owedBy.sort(),
      }));
    const syncOf = async (who: typeof alice, id: string) =>
      (
        await s.messages.wait(who, {
          room: 'REQ-1',
          participant_id: id,
          after_seq: 0,
          timeout_seconds: 1,
        })
      ).sync;

    const toRole = await post(s, alice, lead, await syncOf(alice, lead.participant_id), 'Q1?', {
      kind: 'question',
      mentions: ['frontend'],
    });
    const toMall = await post(s, alice, lead, toRole.sync, 'Q2?', {
      kind: 'question',
      mentions: ['frontend.mall-web'],
    });
    expect(await pending()).toEqual([
      { seq: toRole.seq, owedBy: [web.participant_id, mall.participant_id].sort() },
      { seq: toMall.seq, owedBy: [mall.participant_id] },
    ]);

    // One frontend answering the role question is not enough any more.
    await post(s, host, web, await syncOf(host, web.participant_id), 'A1 from admin-web', {
      kind: 'answer',
      reply_to_seq: toRole.seq,
    });
    expect(await pending()).toEqual([
      { seq: toRole.seq, owedBy: [mall.participant_id] },
      { seq: toMall.seq, owedBy: [mall.participant_id] },
    ]);
    // The mention by handle wakes only that member.
    const woke = await s.messages.wait(host, {
      room: 'REQ-1',
      participant_id: mall.participant_id,
      after_seq: 0,
      only_when_mentioned: true,
      timeout_seconds: 1,
    });
    expect(woke.messages.some((m) => m.seq === toMall.seq)).toBe(true);

    await post(s, host, mall, woke.sync, 'A1 and A2 from mall-web: seq 5', {
      kind: 'answer',
      reply_to_seq: toRole.seq,
    });
    const left = await pending();
    expect(left.map((q) => q.seq)).toEqual([toMall.seq]);
  });

  it('a member of a role that joins after the role answered does not owe the question', async () => {
    const { lead, web, mall } = await room();
    const sync = (
      await s.messages.wait(alice, {
        room: 'REQ-1',
        participant_id: lead.participant_id,
        after_seq: 0,
        timeout_seconds: 1,
      })
    ).sync;
    const q = await post(s, alice, lead, sync, 'Which header?', {
      kind: 'question',
      mentions: ['frontend'],
    });
    for (const m of [web, mall]) {
      const own = await s.messages.wait(host, {
        room: 'REQ-1',
        participant_id: m.participant_id,
        after_seq: 0,
        timeout_seconds: 1,
      });
      await post(s, host, m, own.sync, `answer from ${m.handle}`, {
        kind: 'answer',
        reply_to_seq: q.seq,
      });
    }
    const late = await s.rooms.join(host, {
      room: 'REQ-1',
      role: 'frontend',
      repo: { name: 'h5', worktree: '/w/h5' },
    });
    expect(late.pending_questions ?? []).toEqual([]);
    expect(await s.questions.pending(lead.room.id)).toEqual([]);
  });

  it('frees the handle of a member that left for the next member of its repo', async () => {
    const { mall } = await room();
    await s.rooms.leave(host, { room: 'REQ-1', participant_id: mall.participant_id });
    // Back under a new identity (no participant_id): same handle, not "frontend.mall-web-2".
    const again = await s.rooms.join(bob, {
      room: 'REQ-1',
      role: 'frontend',
      repo: { name: 'Mall.Web', worktree: '/other/mall' },
    });
    expect(again.participant_id).not.toBe(mall.participant_id);
    expect(again.handle).toBe('frontend.mall-web');
    // Another repo does not get it.
    const other = await s.rooms.join(bob, {
      room: 'REQ-1',
      role: 'frontend',
      repo: { name: 'h5', worktree: '/w/h5' },
    });
    expect(other.handle).toBe('frontend.h5');
    // The old member coming back gets a fresh handle instead of a duplicate.
    const old = await s.rooms.join(host, {
      room: 'REQ-1',
      role: 'frontend',
      participant_id: mall.participant_id,
    });
    expect(old.participant_id).toBe(mall.participant_id);
    expect(old.handle).toBe('frontend.mall-web-2');
  });

  it('names members "<owner>·<role>·<repo>" and upgrades an old default name on rejoin', async () => {
    const { lead } = await room();
    const app = await s.rooms.join(host, {
      room: 'REQ-1',
      role: 'app',
      owner: 'Pax',
      repo: { name: 'shop_flutter', worktree: '/w/flutter' },
    });
    const view = app.members.find((m) => m.participant_id === app.participant_id)!;
    expect(view.display_name).toBe('Pax·app·shop_flutter');
    expect(view.owner).toBe('Pax');

    // The lead joined before owner existed: its name follows once it says whose agent it is.
    expect(lead.members.find((m) => m.participant_id === lead.participant_id)?.display_name).toBe(
      'backend·account-service',
    );
    const back = await s.rooms.join(alice, {
      room: 'REQ-1',
      role: 'backend',
      participant_id: lead.participant_id,
      owner: 'Riven',
    });
    const me = back.members.find((m) => m.participant_id === lead.participant_id)!;
    expect(me.display_name).toBe('Riven·backend·account-service');
    expect(me.owner).toBe('Riven');
  });

  it('keeps two testers without a repo apart', async () => {
    await room();
    const qa1 = await s.rooms.join(bob, { room: 'REQ-1', role: 'qa', display_name: 'qa·Lily' });
    await s.access.markOffline([qa1.participant_id]);
    // Same user (Host mode), same role, no repo, but another name: a new member, not a takeover.
    const qa2 = await s.rooms.join(bob, { room: 'REQ-1', role: 'qa', display_name: 'qa·Tom' });
    expect(qa2.participant_id).not.toBe(qa1.participant_id);
    expect([qa1.handle, qa2.handle]).toEqual(['qa', 'qa.qa-tom']);
    // The same tester coming back is resumed.
    const again = await s.rooms.join(bob, { room: 'REQ-1', role: 'qa', display_name: 'qa·Lily' });
    expect(again.participant_id).toBe(qa1.participant_id);
  });
});
