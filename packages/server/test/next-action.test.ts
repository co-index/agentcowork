import type { JoinResult, MessageKind, NextAction, Stage } from '@agentcowork/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import type { Principal } from '../src/domain/models.js';
import { alice, bob, carol, closeServices, makeServices, post, roomWithTwo } from './helpers.js';

/** next_action rules and their priority order (design 8.10). */
describe('next_action', () => {
  let s: Services;
  let host: JoinResult;
  let fe: JoinResult;
  beforeEach(async () => {
    s = makeServices({ idlePauseMs: 50 });
    ({ host, guest: fe } = await roomWithTwo(s));
  });
  afterEach(() => closeServices(s));

  const roomId = async () => (await s.repo.findRoom('REQ-1'))!.id;

  /** next_action as the hub computes it from the stored state. */
  async function nextFor(member: Pick<JoinResult, 'participant_id'>): Promise<NextAction> {
    const room = (await s.repo.findRoom('REQ-1'))!;
    const members = await s.repo.listParticipants(room.id);
    const self = members.find((m) => m.id === member.participant_id)!;
    return s.nextActions.forMember(room, self, members, {
      owedSeqs: (await s.questions.owedBy(self)).map((m) => m.seq),
    });
  }

  async function say(
    member: Pick<JoinResult, 'participant_id'>,
    who: Principal,
    kind: MessageKind,
    content: string,
    extra: { mentions?: string[]; ready?: boolean; replyTo?: number } = {},
  ) {
    return s.thread.append({
      roomId: await roomId(),
      senderType: 'agent',
      participantId: member.participant_id,
      userId: who.userId,
      senderName: null,
      senderRole: null,
      kind,
      content,
      mentions: extra.mentions ?? [],
      replyToSeq: extra.replyTo ?? null,
      evidence: [],
      ready: extra.ready ?? false,
    });
  }

  /** Moves the room to a stage the way stage_set does (start seq included). */
  async function enter(stage: Stage) {
    const id = await roomId();
    await s.repo.updateRoom(id, { stage, stageStartedSeq: await s.repo.currentSeq(id) });
  }

  const setRoom = async (patch: Parameters<Services['repo']['updateRoom']>[1]) =>
    s.repo.updateRoom(await roomId(), patch);

  it('is part of the join results', async () => {
    expect(host.next_action.do).toBe('wait');
    expect(fe.next_action).toMatchObject({ do: 'wait' });
    expect(fe.next_action.why.length).toBeGreaterThan(0);
  });

  it('leave: the room is done or closed, ahead of everything else', async () => {
    await enter('done');
    expect(await nextFor(fe)).toMatchObject({ do: 'leave' });
    await setRoom({ status: 'paused', settings: { pauseKind: 'human' } });
    expect((await nextFor(fe)).do).toBe('leave');
    await enter('research');
    await setRoom({ status: 'closed' });
    expect((await nextFor(host)).do).toBe('leave');
  });

  it('stop: paused by a human or the budget; an idle pause is not a stop', async () => {
    await enter('research');
    await setRoom({ status: 'paused', settings: { pauseKind: 'human', pauseReason: 'x' } });
    expect((await nextFor(fe)).do).toBe('stop');
    await setRoom({ settings: { pauseKind: 'budget' } });
    expect((await nextFor(host)).do).toBe('stop');
    // A pause without a recorded kind counts as a human one.
    await setRoom({ settings: {} });
    expect((await nextFor(fe)).do).toBe('stop');
    await setRoom({ settings: { pauseKind: 'idle' } });
    expect((await nextFor(fe)).do).toBe('post_report');
    await say(fe, bob, 'report', 'Frontend report');
    expect((await nextFor(fe)).do).toBe('wait');
  });

  it('answer: lists the seqs owed, ahead of advance_stage and post_report', async () => {
    await enter('research');
    const q = await say(fe, bob, 'question', 'Which date format?', { mentions: ['backend'] });
    await say(fe, bob, 'report', 'ready', { ready: true });
    expect(await nextFor(host)).toMatchObject({ do: 'answer', seqs: [q.seq] });
    // The asker owes nothing; the answer clears it and the host may move on.
    expect((await nextFor(fe)).do).toBe('wait');
    await say(host, alice, 'answer', 'ISO 8601', { replyTo: q.seq });
    expect((await nextFor(host)).do).toBe('advance_stage');
  });

  it('advance_stage: host only, once every online non-host agent is ready', async () => {
    await enter('research');
    const guest2 = await s.rooms.join(carol, { room: 'REQ-1', role: 'app' });
    await say(fe, bob, 'report', 'FE report', { ready: true });
    expect((await nextFor(host)).do).toBe('wait');
    await say(guest2, carol, 'report', 'App report', { ready: true });
    expect(await nextFor(host)).toMatchObject({ do: 'advance_stage' });
    expect((await nextFor(host)).why).toContain('discuss');
    // A member that is not ready blocks it only while online.
    await enter('discuss');
    expect((await nextFor(host)).do).toBe('wait');
    await s.rooms.leave(carol, {
      room: 'REQ-1',
      participant_id: guest2.participant_id,
      summary: 'bye',
    });
    expect((await nextFor(host)).do).toBe('wait');
    await say(fe, bob, 'chat', 'ready', { ready: true });
    expect((await nextFor(host)).do).toBe('advance_stage');
    // Not for a member that is not the host.
    expect((await nextFor(fe)).do).toBe('wait');
  });

  it('advance_stage needs at least one member besides the host', async () => {
    const solo = await s.rooms.create(carol, {
      title: 'Solo',
      type: 'discussion',
      slug: 'DIS-1',
      requirement: 'question',
      role: 'backend',
    });
    const room = (await s.repo.findRoom('DIS-1'))!;
    await s.repo.updateRoom(room.id, { stage: 'discuss' });
    const members = await s.repo.listParticipants(room.id);
    const self = members.find((m) => m.id === solo.participant_id)!;
    expect(
      (
        await s.nextActions.forMember({ ...room, stage: 'discuss' }, self, members, {
          owedSeqs: [],
        })
      ).do,
    ).toBe('wait');
  });

  it('post_report: past briefing and not yet spoken in the room', async () => {
    expect((await nextFor(fe)).do).toBe('wait'); // briefing
    await enter('research');
    expect(await nextFor(fe)).toMatchObject({ do: 'post_report' });
    // The host already posted the brief when it created the room.
    expect((await nextFor(host)).do).toBe('wait');
    await say(fe, bob, 'chat', 'hello');
    expect((await nextFor(fe)).do).toBe('wait');
  });

  it('post_report in a discussion room asks for the view of the side', async () => {
    await s.rooms.create(carol, {
      title: 'Talk',
      type: 'discussion',
      slug: 'DIS-2',
      role: 'backend',
    });
    const guest = await s.rooms.join(bob, { room: 'DIS-2', role: 'frontend' });
    const room = (await s.repo.findRoom('DIS-2'))!;
    await s.repo.updateRoom(room.id, { stage: 'discuss' });
    const members = await s.repo.listParticipants(room.id);
    const self = members.find((m) => m.id === guest.participant_id)!;
    const next = await s.nextActions.forMember({ ...room, stage: 'discuss' }, self, members, {
      owedSeqs: [],
    });
    expect(next).toMatchObject({ do: 'post_report' });
    expect(next.why).toContain('view');
  });

  it('post_ready: a member whose peers are all ready and who is not', async () => {
    await enter('research');
    const app = await s.rooms.join(carol, { room: 'REQ-1', role: 'app' });
    await say(fe, bob, 'report', 'FE report');
    await say(app, carol, 'report', 'App report');
    expect((await nextFor(fe)).do).toBe('wait');
    await say(app, carol, 'chat', 'ready', { ready: true });
    expect(await nextFor(fe)).toMatchObject({ do: 'post_ready' });
    // Not the host, not in briefing, and not twice.
    expect((await nextFor(host)).do).toBe('wait');
    await say(fe, bob, 'chat', 'ready', { ready: true });
    expect((await nextFor(fe)).do).toBe('wait');
    expect((await nextFor(host)).do).toBe('advance_stage');
    await enter('briefing');
    await s.repo.updateRoom(await roomId(), { stageStartedSeq: 0 });
    expect((await nextFor(app)).do).toBe('wait');
  });

  it('post_ready needs another online member', async () => {
    await enter('research');
    await say(fe, bob, 'report', 'FE report');
    expect((await nextFor(fe)).do).toBe('wait');
  });

  it('wait in the verification stage reminds of delivery_report until one exists', async () => {
    await enter('integrate');
    await say(fe, bob, 'report', 'FE report');
    const before = await nextFor(fe);
    expect(before.do).toBe('wait');
    expect(before.why).toContain('delivery_report');
    // The host has not delivered either, and it is told the same.
    expect((await nextFor(host)).why).toContain('delivery_report');
    await s.deliveries.report(bob, {
      room: 'REQ-1',
      participant_id: fe.participant_id,
      status: 'deployed',
      branch: 'feature/x',
      commit: 'abc1234',
      contract_check: 'not_applicable',
    });
    const after = await nextFor(fe);
    expect(after.do).toBe('wait');
    expect(after.why).not.toContain('delivery_report');
  });

  it('wait results and post results carry next_action', async () => {
    await enter('research');
    const waited = await s.messages.wait(bob, {
      room: 'REQ-1',
      participant_id: fe.participant_id,
      after_seq: 0,
      timeout_seconds: 1,
    });
    expect(waited.next_action.do).toBe('post_report');
    const posted = await post(s, bob, fe, waited.sync, 'FE report', { kind: 'report' });
    expect(posted.next_action.do).toBe('wait');
    // msg_wait agrees with the stored state.
    const again = await s.messages.wait(bob, {
      room: 'REQ-1',
      participant_id: fe.participant_id,
      after_seq: posted.seq,
      timeout_seconds: 1,
    });
    expect(again.next_action.do).toBe('wait');
  });

  it('msg_post returns stop when that post exhausted the room budget', async () => {
    await enter('research');
    await setRoom({ settings: { messageBudget: 1 } });
    const posted = await post(s, bob, fe, fe.sync, 'FE report', { kind: 'report' });
    expect(posted.next_action.do).toBe('stop');
  });
});
