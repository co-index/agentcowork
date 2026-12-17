import type { JoinResult } from '@agentcowork/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServices, type Services } from '../src/app.js';
import { Access } from '../src/services/access.js';
import { IncidentMonitor, type IncidentInput } from '../src/services/incident-monitor.js';
import { Questions } from '../src/services/questions.js';
import { alice, bob } from './helpers.js';

const MIN = 60_000;

describe('IncidentMonitor (design 7.3.1)', () => {
  let now: number;
  let s: Services;
  let access: Access;
  let detect: ReturnType<
    typeof vi.fn<(i: IncidentInput) => Promise<{ id: string; eventId: string }>>
  >;
  let recover: ReturnType<typeof vi.fn<(id: string) => Promise<void>>>;
  let monitor: IncidentMonitor;
  let host: JoinResult;
  let guest: JoinResult;
  let seq: number;
  let conn: number;

  const clock = { now: () => now };
  const advance = (ms: number) => {
    now += ms;
  };

  beforeEach(async () => {
    now = 1_800_000_000_000;
    seq = 0;
    conn = 0;
    s = createServices({ dbPath: ':memory:', waitMaxSeconds: 2, heartbeatSeconds: 0 }, clock);
    // idleAfterMs 0: a member reads idle as soon as a minute passes without a call.
    access = new Access(s.repo, s.bus, clock, 0);
    let events = 0;
    detect = vi.fn(async () => ({ id: `fb${++events}`, eventId: `ev${events}` }));
    recover = vi.fn(async () => undefined);
    monitor = new IncidentMonitor(
      s.repo,
      access,
      new Questions(s.repo),
      { detect, recover },
      clock,
    );
    host = await s.rooms.create(alice, {
      title: 'Talk',
      type: 'discussion',
      slug: 'D-1',
      requirement: 'Talk it through',
      role: 'backend',
    });
    guest = await s.rooms.join(bob, { room: 'D-1', role: 'frontend' });
  });
  afterEach(async () => {
    s.waits.dispose();
    await s.repo.close();
  });

  const id = (j: JoinResult) => j.participant_id;
  const obs = (
    j: JoinResult,
    over: Partial<{
      tool: string;
      outcome: string;
      connection: string;
      resumedSeat: boolean;
      diagnosticId: string;
    }> = {},
  ) =>
    monitor.observe({
      memberId: id(j),
      tool: 'msg_wait',
      outcome: 'ok',
      connection: 'c0',
      diagnosticId: `diag${++seq}`,
      ...over,
    });
  /** A call on a brand-new connection. */
  const reconnect = (j: JoinResult, over: Parameters<typeof obs>[1] = {}) =>
    obs(j, { connection: `c${++conn}`, ...over });

  async function ask(from: Principal2, who: JoinResult, mentions: string[]) {
    const sync = await syncOf(from, who);
    return s.messages.post(from, {
      room: 'D-1',
      participant_id: id(who),
      content: 'Q?',
      kind: 'question',
      mentions,
      expected_last_seq: sync.current_seq,
      reply_token: sync.reply_token,
    });
  }
  async function answer(from: Principal2, who: JoinResult, toSeq: number) {
    const sync = await syncOf(from, who);
    return s.messages.post(from, {
      room: 'D-1',
      participant_id: id(who),
      content: 'A.',
      kind: 'answer',
      reply_to_seq: toSeq,
      expected_last_seq: sync.current_seq,
      reply_token: sync.reply_token,
    });
  }
  async function syncOf(from: Principal2, who: JoinResult) {
    const res = await s.messages.wait(from, {
      room: 'D-1',
      participant_id: id(who),
      after_seq: 0,
      timeout_seconds: 1,
    });
    return res.sync;
  }
  type Principal2 = typeof alice;

  const kindsOf = (kind: string) => detect.mock.calls.filter((c) => c[0].kind === kind);

  /** Sweeps once a minute for `minutes` minutes. */
  async function sweepFor(minutes: number) {
    await monitor.sweep();
    for (let i = 0; i < minutes; i++) {
      advance(MIN);
      await monitor.sweep();
    }
  }

  describe('reconnect and seat resume', () => {
    it('reports the 4th connection change within 10 minutes, not the 3rd', async () => {
      await obs(host);
      for (let i = 0; i < 3; i++) await reconnect(host);
      expect(detect).not.toHaveBeenCalled();
      await reconnect(host);
      expect(detect).toHaveBeenCalledTimes(1);
      const call = detect.mock.calls[0]![0];
      expect(call.kind).toBe('reconnect');
      expect(call.member.id).toBe(id(host));
      expect(call.room.id).toBe(host.room.id);
      expect(call.diagnosticId).toBe('diag5');
    });

    it('reports a resumed seat as seat_resume', async () => {
      await obs(host);
      for (let i = 0; i < 3; i++) await reconnect(host);
      await reconnect(host, { tool: 'room_join', resumedSeat: true });
      expect(detect.mock.calls[0]![0].kind).toBe('seat_resume');
    });

    it('counts a reconnect and its resumed room_join once', async () => {
      await obs(host);
      for (let i = 0; i < 3; i++) {
        await reconnect(host);
        await obs(host, { tool: 'room_join', resumedSeat: true, connection: `c${conn}` });
      }
      expect(detect).not.toHaveBeenCalled();
    });

    it('detects repeated resumed room_join on one connection', async () => {
      for (let i = 0; i < 3; i++) await obs(host, { tool: 'room_join', resumedSeat: true });
      expect(detect).not.toHaveBeenCalled();
      await obs(host, { tool: 'room_join', resumedSeat: true });
      expect(detect).toHaveBeenCalledTimes(1);
      expect(detect.mock.calls[0]![0].kind).toBe('seat_resume');
    });

    it('does not count the first connection, calls on one connection, or a new process', async () => {
      for (let i = 0; i < 10; i++) await obs(host);
      expect(detect).not.toHaveBeenCalled();
      // After a Hub restart the monitor starts empty: every agent reconnects once.
      for (const [member, name] of [
        [host, 'a'],
        [guest, 'b'],
      ] as const) {
        await obs(member, { connection: name });
      }
      expect(detect).not.toHaveBeenCalled();
    });

    it('does not count changes spread over more than the window', async () => {
      await obs(host);
      for (let i = 0; i < 8; i++) {
        advance(4 * MIN);
        await reconnect(host);
      }
      expect(detect).not.toHaveBeenCalled();
    });

    it('raises one event per segment, recovers when stable, and counts afresh', async () => {
      await obs(host);
      for (let i = 0; i < 4; i++) await reconnect(host);
      for (let i = 0; i < 3; i++) await reconnect(host);
      expect(detect).toHaveBeenCalledTimes(1);

      advance(9 * MIN);
      await obs(host, { connection: `c${conn}` });
      expect(recover).not.toHaveBeenCalled();
      advance(2 * MIN);
      await obs(host, { connection: `c${conn}` });
      expect(recover).toHaveBeenCalledWith('ev1');
      await obs(host, { connection: `c${conn}` });
      expect(recover).toHaveBeenCalledTimes(1);

      for (let i = 0; i < 3; i++) await reconnect(host);
      expect(detect).toHaveBeenCalledTimes(1);
      await reconnect(host);
      expect(detect).toHaveBeenCalledTimes(2);
    });

    it('recovers from the sweep once the seat called again and stayed stable', async () => {
      await obs(host);
      for (let i = 0; i < 4; i++) await reconnect(host);
      await obs(host, { connection: `c${conn}` });
      advance(11 * MIN);
      await monitor.sweep();
      expect(recover).toHaveBeenCalledWith('ev1');
    });

    it('forget starts the count over', async () => {
      await obs(host);
      for (let i = 0; i < 3; i++) await reconnect(host);
      monitor.forget(id(host));
      await reconnect(host);
      await reconnect(host);
      expect(detect).not.toHaveBeenCalled();
    });
  });

  describe('tool failure', () => {
    const fail = (j: JoinResult, tool = 'board_get') => obs(j, { tool, outcome: 'exception' });

    it('reports 3 internal exceptions of one tool in a row', async () => {
      await fail(host);
      await fail(host);
      expect(detect).not.toHaveBeenCalled();
      await fail(host);
      expect(detect).toHaveBeenCalledTimes(1);
      const call = detect.mock.calls[0]![0];
      expect(call).toMatchObject({
        kind: 'tool_failure',
        tool: 'board_get',
        errorCode: 'INTERNAL',
      });
      await fail(host);
      await fail(host);
      expect(detect).toHaveBeenCalledTimes(1);
    });

    it('is not triggered by a success, a business error or another tool in between', async () => {
      await fail(host);
      await fail(host);
      await obs(host, { tool: 'board_get', outcome: 'ok' });
      await fail(host);
      await fail(host);
      await obs(host, { tool: 'board_get', outcome: 'NOT_FOUND' });
      await fail(host);
      expect(detect).not.toHaveBeenCalled();
      // Other tools keep their own streaks.
      await fail(host, 'msg_list');
      await fail(host, 'knowledge_search');
      await fail(host, 'msg_list');
      await fail(host, 'knowledge_search');
      expect(detect).not.toHaveBeenCalled();
    });

    it('does not count business errors as exceptions', async () => {
      for (let i = 0; i < 6; i++) await obs(host, { tool: 'msg_post', outcome: 'ROOM_PAUSED' });
      expect(detect).not.toHaveBeenCalled();
    });

    it('recovers when the tool works again, then counts afresh', async () => {
      for (let i = 0; i < 3; i++) await fail(host);
      await obs(host, { tool: 'board_get', outcome: 'ok' });
      expect(recover).toHaveBeenCalledWith('ev1');
      await fail(host);
      await fail(host);
      expect(detect).toHaveBeenCalledTimes(1);
      await fail(host);
      expect(detect).toHaveBeenCalledTimes(2);
    });

    it('ignores tool names that are not plain identifiers', async () => {
      for (let i = 0; i < 4; i++)
        await obs(host, { tool: 'drop table; ' + 'x'.repeat(80), outcome: 'exception' });
      expect(detect).not.toHaveBeenCalled();
    });
  });

  describe('sync loop', () => {
    const stale = (j: JoinResult) => obs(j, { tool: 'msg_post', outcome: 'STALE_CONTEXT' });

    it('reports repeated msg_post sync failures even with msg_wait in between', async () => {
      await stale(host);
      await obs(host, { tool: 'msg_wait' });
      await stale(host);
      await obs(host, { tool: 'msg_wait', outcome: 'exception' });
      expect(detect).not.toHaveBeenCalled();
      await obs(host, { tool: 'msg_post', outcome: 'TOKEN_INVALID' });
      expect(detect).toHaveBeenCalledTimes(1);
      expect(detect.mock.calls[0]![0]).toMatchObject({
        kind: 'sync_loop',
        tool: 'msg_post',
        errorCode: 'TOKEN_INVALID',
      });
    });

    it('describes the streak from the message service count, without content', async () => {
      const facts = {
        code: 'STALE_CONTEXT' as const,
        missedCount: 4,
        senders: 2,
        tokenAgeMs: 30_000,
      };
      const withNote = new IncidentMonitor(
        s.repo,
        access,
        new Questions(s.repo),
        { detect, recover },
        clock,
        { last: () => ({ ...facts, inRow: 5 }) },
      );
      for (let i = 0; i < 5; i++)
        await withNote.observe({
          memberId: id(host),
          tool: 'msg_post',
          outcome: 'STALE_CONTEXT',
          connection: 'c0',
          diagnosticId: `note${i}`,
        });
      expect(detect).toHaveBeenCalledTimes(1);
      expect(detect.mock.calls[0]![0].note).toContain('讨论较快');
    });

    it('waits for 5 conflicts in a busy room, but reports stale tokens at 3', async () => {
      let last = {
        code: 'STALE_CONTEXT' as const,
        missedCount: 1,
        senders: 1,
        tokenAgeMs: 20_000,
        inRow: 1,
      };
      const paced = new IncidentMonitor(
        s.repo,
        access,
        new Questions(s.repo),
        { detect, recover },
        clock,
        { last: () => last },
      );
      const post = (j: JoinResult, outcome: string, i: number) =>
        paced.observe({
          memberId: id(j),
          tool: 'msg_post',
          outcome,
          connection: 'c0',
          diagnosticId: `busy${i}`,
        });
      for (let i = 0; i < 4; i++) await post(host, 'STALE_CONTEXT', i);
      expect(detect).not.toHaveBeenCalled();
      await post(host, 'STALE_CONTEXT', 4);
      expect(detect).toHaveBeenCalledTimes(1);

      // Nothing new was missed: the client keeps presenting an old token.
      last = { ...last, missedCount: 0, senders: 0 };
      for (let i = 0; i < 3; i++) await post(guest, 'STALE_CONTEXT', 10 + i);
      expect(detect).toHaveBeenCalledTimes(2);
    });

    it('does not report a single conflict or a conflict followed by success', async () => {
      await stale(host);
      await obs(host, { tool: 'msg_post' });
      await stale(host);
      await stale(host);
      await obs(host, { tool: 'msg_post', outcome: 'ROOM_PAUSED' });
      await stale(host);
      expect(detect).not.toHaveBeenCalled();
    });

    it('does not chain failures that are far apart', async () => {
      for (let i = 0; i < 5; i++) {
        advance(11 * MIN);
        await stale(host);
      }
      expect(detect).not.toHaveBeenCalled();
    });

    it('raises one event and recovers on a successful msg_post', async () => {
      for (let i = 0; i < 5; i++) await stale(host);
      expect(detect).toHaveBeenCalledTimes(1);
      await obs(host, { tool: 'msg_wait' });
      expect(recover).not.toHaveBeenCalled();
      await obs(host, { tool: 'msg_post' });
      expect(recover).toHaveBeenCalledWith('ev1');
      for (let i = 0; i < 3; i++) await stale(host);
      expect(detect).toHaveBeenCalledTimes(2);
    });
  });

  describe('listener idle', () => {
    beforeEach(async () => {
      await obs(guest);
    });

    it('reports an owed question with no listening for 5 minutes, once', async () => {
      const q = await ask(alice, host, ['frontend']);
      await sweepFor(5);
      expect(detect).not.toHaveBeenCalled();
      await sweepFor(1);
      expect(detect).toHaveBeenCalledTimes(1);
      expect(detect.mock.calls[0]![0]).toMatchObject({ kind: 'listener_idle' });
      expect(detect.mock.calls[0]![0].member.id).toBe(id(guest));
      expect(detect.mock.calls[0]![0].diagnosticId).toBeUndefined();
      await sweepFor(10);
      expect(kindsOf('listener_idle')).toHaveLength(1);
      expect(q.seq).toBeGreaterThan(0);
    });

    it('recovers when the member listens again and when it answers', async () => {
      const q = await ask(alice, host, ['frontend']);
      await sweepFor(6);
      access.beginWait(id(guest));
      await sweepFor(1);
      expect(recover).toHaveBeenCalledWith('ev1');
      access.endWait(id(guest));

      await sweepFor(5);
      expect(detect).toHaveBeenCalledTimes(2);
      await answer(bob, guest, q.seq);
      await sweepFor(1);
      expect(recover).toHaveBeenCalledWith('ev2');
    });

    it('restarts the clock when the member listens in between', async () => {
      await ask(alice, host, ['frontend']);
      await sweepFor(4);
      access.beginWait(id(guest));
      await sweepFor(1);
      access.endWait(id(guest));
      await sweepFor(4);
      expect(detect).not.toHaveBeenCalled();
    });

    it('stays quiet while the member listens, without a question, or for the asker', async () => {
      await sweepFor(10);
      await ask(alice, host, ['frontend']);
      access.beginWait(id(guest));
      await sweepFor(10);
      expect(detect).not.toHaveBeenCalled();
    });

    it('ignores questions that wait on a human, and @all', async () => {
      await ask(alice, host, ['product']);
      await ask(alice, host, ['@all']);
      await sweepFor(10);
      expect(detect).not.toHaveBeenCalled();
    });

    it('ignores paused rooms, left members and Web seats', async () => {
      await ask(alice, host, ['frontend']);
      await sweepFor(3);
      await s.repo.updateRoom(host.room.id, { status: 'paused' });
      await sweepFor(10);
      await s.repo.updateRoom(host.room.id, { status: 'open' });
      await s.repo.updateParticipant(id(guest), { status: 'left' });
      await sweepFor(10);
      await s.repo.updateParticipant(id(guest), { status: 'online', client: { name: 'web' } });
      await sweepFor(10);
      expect(detect).not.toHaveBeenCalled();
    });

    it('does not report a member that has been away for over a day', async () => {
      // Another member revives the room days later; the long-gone member is just away.
      advance(25 * 60 * MIN);
      await obs(host);
      await ask(alice, host, ['frontend']);
      await s.repo.updateParticipant(id(guest), { status: 'offline' });
      await sweepFor(10);
      expect(kindsOf('listener_idle')).toHaveLength(0);
    });

    it('reports an offline member that owes an answer for 5 minutes', async () => {
      await ask(alice, host, ['frontend']);
      await s.repo.updateParticipant(id(guest), { status: 'offline' });
      await sweepFor(4);
      expect(detect).not.toHaveBeenCalled();
      await sweepFor(1);
      expect(kindsOf('listener_idle')).toHaveLength(1);
      // It comes back and listens: recovered.
      await s.repo.updateParticipant(id(guest), { status: 'online' });
      access.beginWait(id(guest));
      await sweepFor(1);
      expect(recover).toHaveBeenCalledWith('ev1');
    });

    it('does not report a member that keeps calling (not idle, gaps in between)', async () => {
      await ask(alice, host, ['frontend']);
      for (let i = 0; i < 12; i++) {
        advance(MIN);
        await s.repo.updateParticipant(id(guest), { lastSeenAt: now });
        await monitor.sweep();
      }
      expect(detect).not.toHaveBeenCalled();
    });

    it('restarts the 5 minutes when the member made a call in between', async () => {
      await ask(alice, host, ['frontend']);
      await sweepFor(4);
      advance(MIN);
      await s.repo.updateParticipant(id(guest), { lastSeenAt: now });
      await monitor.sweep();
      await sweepFor(3);
      expect(detect).not.toHaveBeenCalled();
    });

    it('judges listeners in development stages, but not a stalled discussion there', async () => {
      await s.repo.updateRoom(host.room.id, { type: 'feature', stage: 'integrate' });
      await ask(alice, host, ['frontend']);
      await s.repo.updateParticipant(id(guest), {
        development: { status: 'developing', contractVersion: null, updatedAt: now },
      });
      await sweepFor(20);
      expect(kindsOf('listener_idle')).toHaveLength(1);
      expect(kindsOf('discussion_stall')).toHaveLength(0);
    });

    it('judges members present before this process started (never observed)', async () => {
      const late = new IncidentMonitor(
        s.repo,
        access,
        new Questions(s.repo),
        { detect, recover },
        clock,
      );
      await ask(alice, host, ['frontend']);
      await late.sweep();
      for (let i = 0; i < 5; i++) {
        advance(MIN);
        await late.sweep();
      }
      expect(detect).not.toHaveBeenCalled();
      advance(MIN);
      await late.sweep();
      expect(detect).toHaveBeenCalledTimes(1);
      expect(detect.mock.calls[0]![0].member.id).toBe(id(guest));
    });

    it('skips open rooms that have been quiet for over an hour', async () => {
      await ask(alice, host, ['frontend']);
      advance(61 * MIN);
      await sweepFor(30);
      expect(detect).not.toHaveBeenCalled();
    });
  });

  describe('listener evidence and local confirmation', () => {
    it('excludes announced waits from both detectors until the protection expires', async () => {
      await ask(alice, host, ['frontend']);
      access.markAway((await s.repo.findParticipant(id(guest)))!);
      await sweepFor(20);
      expect(detect).not.toHaveBeenCalled();
      advance(41 * MIN);
      await s.repo.updateRoom(host.room.id, { lastMessageAt: now });
      await sweepFor(6);
      expect(kindsOf('listener_idle')).toHaveLength(1);
    });
    it('stores only timing, role, close evidence and sequence numbers in feedback', async () => {
      const q = await ask(alice, host, ['frontend']);
      const before = now;
      advance(MIN);
      const live = new IncidentMonitor(s.repo, access, new Questions(s.repo), s.feedback, clock);
      live.disconnected(id(guest));
      await access.markOffline([id(guest)]);
      await live.sweep();
      advance(6 * MIN);
      await live.sweep();
      const event = (await s.feedback.list({ source: 'hub' })).feedback[0]!.events![0]!;
      expect(event.evidence).toEqual({
        reason: 'client_closed',
        role: 'frontend',
        owed_seqs: [q.seq],
        last_active_at: new Date(before).toISOString(),
        closed_at: new Date(before + MIN).toISOString(),
        since: new Date(before + MIN).toISOString(),
      });
      expect(JSON.stringify(event)).not.toContain('Q?');
    });
    it.each([
      ['offline', 'offline_before_restart'],
      ['waiting', 'not_resumed'],
      ['online', 'unknown'],
    ] as const)('uses boot evidence for %s, not guesses', async (status, reason) => {
      await ask(alice, host, ['frontend']);
      await s.repo.updateParticipant(id(guest), { status });
      const reboot = new IncidentMonitor(
        s.repo,
        access,
        new Questions(s.repo),
        { detect, recover },
        clock,
      );
      advance(MIN);
      await reboot.sweep();
      advance(6 * MIN);
      await reboot.sweep();
      expect(detect.mock.calls[0]?.[0].evidence?.reason).toBe(reason);
    });
    it.each(['interrupted', 'renewing'] as const)(
      'records the %s reason before idle',
      async (reason) => {
        await ask(alice, host, ['frontend']);
        const p = (await s.repo.findParticipant(id(guest)))!;
        const ticket = access.waitEntered(p);
        access.waitSettled(p);
        if (reason === 'interrupted') access.waitCancelled(p, ticket);
        else access.waitEmpty(p, ticket);
        await sweepFor(7);
        expect(detect.mock.calls[0]?.[0].evidence).toMatchObject({
          reason: reason === 'interrupted' ? reason : 'not_renewed',
          last_wait_at: expect.any(String),
        });
      },
    );
  });

  describe('discussion stall', () => {
    beforeEach(async () => {
      await obs(host);
      await obs(guest);
    });

    it('reports an owed question with no progress for 15 minutes, once per question', async () => {
      const q = await ask(alice, host, ['frontend']);
      access.beginWait(id(guest));
      await sweepFor(14);
      expect(detect).not.toHaveBeenCalled();
      await sweepFor(1);
      expect(detect).toHaveBeenCalledTimes(1);
      expect(detect.mock.calls[0]![0]).toMatchObject({ kind: 'discussion_stall' });
      await sweepFor(30);
      expect(detect).toHaveBeenCalledTimes(1);

      await answer(bob, guest, q.seq);
      await sweepFor(1);
      expect(recover).toHaveBeenCalledWith('ev1');
    });

    it('does not report the same question twice after recovery by progress', async () => {
      await ask(alice, host, ['frontend']);
      access.beginWait(id(guest));
      await sweepFor(15);
      expect(detect).toHaveBeenCalledTimes(1);
      // The question stays open: more chat does not make it a new stall.
      await s.messages.post(alice, {
        room: 'D-1',
        participant_id: id(host),
        content: 'more',
        kind: 'chat',
        expected_last_seq: (await syncOf(alice, host)).current_seq,
        reply_token: (await syncOf(alice, host)).reply_token,
      });
      await sweepFor(40);
      expect(detect).toHaveBeenCalledTimes(1);
    });

    it('counts progress: a new message resets the 15 minutes', async () => {
      access.beginWait(id(guest));
      await ask(alice, host, ['frontend']);
      await sweepFor(10);
      await ask(alice, host, ['frontend']);
      await sweepFor(10);
      expect(detect).not.toHaveBeenCalled();
    });

    it('stays quiet for a paused room and for a single present agent', async () => {
      access.beginWait(id(guest));
      await ask(alice, host, ['frontend']);
      await s.repo.updateRoom(host.room.id, { status: 'paused' });
      await sweepFor(30);
      await s.repo.updateRoom(host.room.id, { status: 'open' });
      expect(detect).not.toHaveBeenCalled();

      await s.repo.updateParticipant(id(host), { status: 'offline' });
      await sweepFor(30);
      expect(detect).not.toHaveBeenCalled();
    });

    it('also works for a process that never observed the members', async () => {
      const late = new IncidentMonitor(
        s.repo,
        access,
        new Questions(s.repo),
        { detect, recover },
        clock,
      );
      await ask(alice, host, ['frontend']);
      access.beginWait(id(guest));
      await late.sweep();
      for (let i = 0; i < 15; i++) {
        advance(MIN);
        await late.sweep();
      }
      expect(detect).toHaveBeenCalledTimes(1);
      expect(detect.mock.calls[0]![0].kind).toBe('discussion_stall');
    });

    it('ignores questions that wait on a human', async () => {
      await ask(alice, host, ['product']);
      await sweepFor(40);
      expect(detect).not.toHaveBeenCalled();
    });

    it('ignores a finished room', async () => {
      await ask(alice, host, ['frontend']);
      await s.repo.updateRoom(host.room.id, { status: 'closed' });
      await sweepFor(40);
      expect(detect).not.toHaveBeenCalled();
    });
  });

  describe('cost and diagnostics', () => {
    it('rotates a bounded sweep through all active rooms without losing observation time', async () => {
      const room = (await s.repo.findRoom(host.room.id))!;
      const candidates = Array.from({ length: 101 }, (_, i) => ({ ...room, id: `rotation-${i}` }));
      vi.spyOn(s.repo, 'listRooms').mockResolvedValue(candidates);
      const visited = vi.spyOn(s.repo, 'listQuestions').mockResolvedValue([]);
      await monitor.sweep();
      expect(visited).toHaveBeenCalledTimes(100);
      await monitor.sweep();
      expect(new Set(visited.mock.calls.map(([id]) => id)).size).toBe(101);
    });
    it('does not touch the database on normal calls', async () => {
      const find = vi.spyOn(s.repo, 'findParticipant');
      const findRoom = vi.spyOn(s.repo, 'findRoom');
      const list = vi.spyOn(s.repo, 'listParticipants');
      for (let i = 0; i < 20; i++) await obs(host, { tool: i % 2 ? 'msg_post' : 'msg_wait' });
      await obs(host, { tool: 'msg_post', outcome: 'STALE_CONTEXT' });
      await obs(host, { tool: 'board_get', outcome: 'NOT_FOUND' });
      expect(find).not.toHaveBeenCalled();
      expect(findRoom).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
    });

    it('sweeps a room without questions with no member queries', async () => {
      const members = vi.spyOn(s.repo, 'listParticipants');
      await sweepFor(3);
      expect(members).not.toHaveBeenCalled();
    });

    it('sweeps with one room query however many members it tracks', async () => {
      await obs(host);
      await obs(guest);
      await monitor.sweep();
      const rooms = vi.spyOn(s.repo, 'listRooms');
      await monitor.sweep();
      await monitor.sweep();
      expect(rooms).toHaveBeenCalledTimes(2);
    });

    it('never uses one diagnostic id for two events', async () => {
      await obs(host);
      for (let i = 0; i < 2; i++) {
        await obs(host, { tool: 'msg_post', outcome: 'exception' });
      }
      for (let i = 0; i < 3; i++) await reconnect(host);
      // This call is both the 4th connection change and the 3rd exception.
      await reconnect(host, { tool: 'msg_post', outcome: 'exception', diagnosticId: 'shared' });
      expect(detect).toHaveBeenCalledTimes(2);
      const ids = detect.mock.calls.map((c) => c[0].diagnosticId).filter((d) => d !== undefined);
      expect(ids).toEqual(['shared']);
    });

    it('does not leak raw input into the event', async () => {
      await obs(host);
      for (let i = 0; i < 4; i++) {
        await reconnect(host, { tool: 'msg_post', outcome: 'exception' });
      }
      for (const [input] of detect.mock.calls) {
        expect(Object.keys(input).sort()).toEqual(
          ['diagnosticId', 'errorCode', 'kind', 'member', 'room', 'tool'].filter((k) => k in input),
        );
      }
    });
  });

  describe('observe on rooms that are not running', () => {
    it.each([
      ['paused', { status: 'paused' as const }],
      ['closed', { status: 'closed' as const }],
      ['done', { stage: 'done' as const }],
    ])('raises nothing in a %s room', async (_name, patch) => {
      await s.repo.updateRoom(host.room.id, patch);
      await obs(host);
      for (let i = 0; i < 5; i++) await reconnect(host);
      for (let i = 0; i < 4; i++) await obs(host, { tool: 'board_get', outcome: 'exception' });
      expect(detect).not.toHaveBeenCalled();
    });

    it('raises once the room runs again', async () => {
      await s.repo.updateRoom(host.room.id, { status: 'paused' });
      await obs(host);
      for (let i = 0; i < 5; i++) await reconnect(host);
      await s.repo.updateRoom(host.room.id, { status: 'open' });
      await reconnect(host);
      expect(detect).toHaveBeenCalledTimes(1);
    });
  });

  describe('concurrency', () => {
    it('raises one event when several calls cross the threshold at once', async () => {
      let release!: () => void;
      detect.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve({ id: 'fb', eventId: 'evx' });
          }),
      );
      await obs(host, { tool: 'board_get', outcome: 'exception' });
      await obs(host, { tool: 'board_get', outcome: 'exception' });
      const batch = Promise.all(
        [1, 2, 3, 4].map(() => obs(host, { tool: 'board_get', outcome: 'exception' })),
      );
      await vi.waitFor(() => expect(detect).toHaveBeenCalledTimes(1));
      release();
      await batch;
      expect(detect).toHaveBeenCalledTimes(1);
    });

    it('lets an early recovery wait for the event that is still being raised', async () => {
      let release!: () => void;
      detect.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve({ id: 'fb', eventId: 'evx' });
          }),
      );
      for (let i = 0; i < 2; i++) await obs(host, { tool: 'board_get', outcome: 'exception' });
      const third = obs(host, { tool: 'board_get', outcome: 'exception' });
      await vi.waitFor(() => expect(detect).toHaveBeenCalledTimes(1));
      await obs(host, { tool: 'board_get' });
      release();
      await third;
      expect(recover).toHaveBeenCalledWith('evx');
    });
  });

  describe('fault tolerance', () => {
    it('observe never rejects when feedback fails, and retries after a pause', async () => {
      detect.mockRejectedValueOnce(new Error('rate limited'));
      await obs(host);
      for (let i = 0; i < 4; i++) await reconnect(host);
      expect(detect).toHaveBeenCalledTimes(1);
      await expect(reconnect(host)).resolves.toBeUndefined();
      expect(detect).toHaveBeenCalledTimes(1);
      advance(6 * MIN);
      await reconnect(host);
      expect(detect).toHaveBeenCalledTimes(2);
      advance(1 * MIN);
      await reconnect(host);
      expect(detect).toHaveBeenCalledTimes(2);
    });

    it('keeps the episode and retries when recover fails', async () => {
      for (let i = 0; i < 3; i++) await obs(host, { tool: 'board_get', outcome: 'exception' });
      recover.mockRejectedValueOnce(new Error('down'));
      await obs(host, { tool: 'board_get' });
      expect(recover).toHaveBeenCalledTimes(1);
      await obs(host, { tool: 'board_get' });
      expect(recover).toHaveBeenCalledTimes(1);
      advance(6 * MIN);
      await obs(host, { tool: 'board_get' });
      expect(recover).toHaveBeenCalledTimes(2);
    });

    it('survives a broken repository in observe and sweep', async () => {
      await obs(host);
      await obs(guest);
      await ask(alice, host, ['frontend']);
      vi.spyOn(s.repo, 'listRooms').mockRejectedValue(new Error('db gone'));
      vi.spyOn(s.repo, 'findParticipant').mockRejectedValue(new Error('db gone'));
      for (let i = 0; i < 4; i++) await expect(reconnect(host)).resolves.toBeUndefined();
      await expect(monitor.sweep()).resolves.toBeUndefined();
      expect(detect).not.toHaveBeenCalled();
    });

    it('survives a throwing feedback implementation and bad input', async () => {
      detect.mockImplementation(() => {
        throw new Error('sync throw');
      });
      await obs(host);
      for (let i = 0; i < 4; i++) await reconnect(host);
      await expect(
        monitor.observe({
          memberId: undefined as unknown as string,
          tool: undefined as unknown as string,
          outcome: undefined as unknown as string,
          connection: undefined as unknown as string,
          diagnosticId: undefined as unknown as string,
        }),
      ).resolves.toBeUndefined();
      expect(() => monitor.forget(undefined as unknown as string)).not.toThrow();
    });

    it('does not run two sweeps at once', async () => {
      await obs(guest);
      const gate = vi.spyOn(s.repo, 'listRooms');
      await Promise.all([monitor.sweep(), monitor.sweep(), monitor.sweep()]);
      expect(gate.mock.calls.length).toBeLessThanOrEqual(1);
    });
  });
});
