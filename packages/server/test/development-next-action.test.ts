import type { JoinResult, Stage } from '@agentcowork/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DevelopmentProgress } from '../src/domain/development.js';
import type { Services } from '../src/app.js';
import { alice, bob, closeServices, makeServices, roomWithTwo } from './helpers.js';

/** Registered progress beats a ready flag in next_action; unregistered members keep the old rules (8.8). */
describe('next_action with development progress', () => {
  let s: Services;
  let host: JoinResult;
  let fe: JoinResult;

  beforeEach(async () => {
    s = makeServices();
    ({ host, guest: fe } = await roomWithTwo(s));
    const id = (await s.repo.findRoom('REQ-1'))!.id;
    await s.repo.updateRoom(id, { stage: 'integrate' as Stage, stageStartedSeq: 0 });
  });
  afterEach(() => closeServices(s));

  const say = (member: JoinResult, who: typeof bob, ready: boolean) =>
    s.thread.append({
      roomId: host.room.id,
      senderType: 'agent',
      participantId: member.participant_id,
      userId: who.userId,
      senderName: null,
      senderRole: null,
      kind: 'report',
      content: 'report',
      mentions: [],
      replyToSeq: null,
      evidence: [],
      ready,
    });

  const progress = (member: JoinResult, p: Partial<DevelopmentProgress> & { status: string }) =>
    s.repo.updateParticipant(member.participant_id, {
      development: { contractVersion: null, updatedAt: 1, ...p } as DevelopmentProgress,
    });

  const deliver = (member: JoinResult, who: typeof bob) =>
    s.deliveries.report(who, {
      room: 'REQ-1',
      participant_id: member.participant_id,
      status: 'deployed',
      branch: 'feature/x',
      commit: 'abc1234',
      contract_check: 'not_applicable',
    });

  async function nextFor(member: JoinResult) {
    const room = (await s.repo.findRoom('REQ-1'))!;
    const members = await s.repo.listParticipants(room.id);
    const self = members.find((m) => m.id === member.participant_id)!;
    return s.nextActions.forMember(room, self, members, { owedSeqs: [] });
  }

  it('keeps the old advice for members that never reported progress', async () => {
    await say(host, alice, false);
    await say(fe, bob, true);
    await deliver(fe, bob);
    expect((await nextFor(host)).do).toBe('advance_stage');
  });

  it('a host still developing keeps its members from being told to say ready', async () => {
    await say(host, alice, false);
    await say(fe, bob, false);
    await deliver(fe, bob);
    expect((await nextFor(fe)).do).toBe('wait');
    await progress(host, { status: 'developing' });
    // Everyone else (only the host here) is not "ready" by flag, so nothing changes for fe...
    expect((await nextFor(fe)).do).toBe('wait');
    // ...and a host that is developing is never told to advance.
    await say(fe, bob, true);
    const hostNext = await nextFor(host);
    expect(hostNext.do).toBe('wait');
    expect(hostNext.why).toContain('still developing');
    await progress(host, { status: 'passed' });
    expect((await nextFor(host)).do).toBe('advance_stage');
  });

  it('a pending or failed member holds the host, a passed one does not', async () => {
    await say(host, alice, false);
    await say(fe, bob, true);
    await deliver(fe, bob);
    for (const [status, why] of [
      ['pending', 'not started'],
      ['failed', 'failed'],
    ] as const) {
      await progress(fe, { status });
      const next = await nextFor(host);
      expect(next.do).toBe('wait');
      expect(next.why).toContain(why);
    }
    await progress(fe, { status: 'passed' });
    expect((await nextFor(host)).do).toBe('advance_stage');
  });

  it('a member that worked on an older version holds the room, and so does one with none', async () => {
    await say(host, alice, false);
    await say(fe, bob, true);
    await deliver(fe, bob);
    await s.board.updateByAgent(alice, {
      room: 'REQ-1',
      participant_id: host.participant_id,
      key: 'contract',
      content: 'v1',
      base_version: 0,
    });
    await s.board.updateByAgent(alice, {
      room: 'REQ-1',
      participant_id: host.participant_id,
      key: 'contract',
      content: 'v2',
      base_version: 1,
    });
    await progress(fe, { status: 'passed', contractVersion: 1 });
    const behind = await nextFor(host);
    expect(behind.do).toBe('wait');
    expect(behind.why).toContain('contract v1');
    await progress(fe, { status: 'passed', contractVersion: null });
    expect((await nextFor(host)).why).toContain('without a contract version');
    await progress(fe, { status: 'passed', contractVersion: 2 });
    expect((await nextFor(host)).do).toBe('advance_stage');
  });

  it('progress outside the development stages is ignored', async () => {
    await say(host, alice, false);
    await say(fe, bob, true);
    await deliver(fe, bob);
    await progress(fe, { status: 'developing' });
    const id = (await s.repo.findRoom('REQ-1'))!.id;
    await s.repo.updateRoom(id, { stage: 'align' as Stage, stageStartedSeq: 0 });
    expect((await nextFor(host)).do).toBe('advance_stage');
  });
});
