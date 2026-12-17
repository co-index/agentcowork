import type { JoinResult, Stage } from '@agentcowork/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { alice, bob, carol, closeServices, makeServices, roomWithTwo } from './helpers.js';

/** next_action while verifying: readiness without a delivery is not enough (design 8.10). */
describe('next_action in the verification stage', () => {
  let s: Services;
  let host: JoinResult;
  let fe: JoinResult;
  let app: JoinResult;

  beforeEach(async () => {
    s = makeServices();
    ({ host, guest: fe } = await roomWithTwo(s));
    app = await s.rooms.join(carol, { room: 'REQ-1', role: 'app' });
    const id = (await s.repo.findRoom('REQ-1'))!.id;
    await s.repo.updateRoom(id, { stage: 'integrate' as Stage, stageStartedSeq: 0 });
  });
  afterEach(() => closeServices(s));

  async function say(member: JoinResult, who: typeof bob, content: string, ready: boolean) {
    await s.thread.append({
      roomId: host.room.id,
      senderType: 'agent',
      participantId: member.participant_id,
      userId: who.userId,
      senderName: null,
      senderRole: null,
      kind: 'report',
      content,
      mentions: [],
      replyToSeq: null,
      evidence: [],
      ready,
    });
  }

  async function nextFor(member: JoinResult) {
    const room = (await s.repo.findRoom('REQ-1'))!;
    const members = await s.repo.listParticipants(room.id);
    const self = members.find((m) => m.id === member.participant_id)!;
    return s.nextActions.forMember(room, self, members, { owedSeqs: [] });
  }

  const deliver = (member: JoinResult, who: typeof bob) =>
    s.deliveries.report(who, {
      room: 'REQ-1',
      participant_id: member.participant_id,
      status: 'deployed',
      branch: 'feature/x',
      commit: 'abc1234',
      contract_check: 'not_applicable',
    });

  it('a member without a delivery is not told to say ready', async () => {
    await say(host, alice, 'Host report', true);
    await say(fe, bob, 'FE report', true);
    await say(app, carol, 'App report', false);
    // Everyone else is ready, but the app member has not implemented anything.
    const before = await nextFor(app);
    expect(before.do).toBe('wait');
    expect(before.why).toContain('delivery_report');
    await deliver(app, carol);
    expect((await nextFor(app)).do).toBe('post_ready');
  });

  it('qa, product and ui members never deliver, so they do not hold the room', async () => {
    const dave = { userId: 'u_dave', name: 'dave', scope: 'personal' as const };
    const qa = await s.rooms.join(dave, { room: 'REQ-1', role: 'qa' });
    await say(host, alice, 'Host report', false);
    await say(fe, bob, 'FE report', true);
    await say(app, carol, 'App report', true);
    await say(qa, dave, 'QA report', true);
    await deliver(fe, bob);
    await deliver(app, carol);
    expect((await nextFor(host)).do).toBe('advance_stage');
  });

  it('the host does not advance while a member has no delivery', async () => {
    await say(host, alice, 'Host report', false);
    await say(fe, bob, 'FE report', true);
    await say(app, carol, 'App report', true);
    await deliver(fe, bob);
    const waiting = await nextFor(host);
    expect(waiting.do).toBe('wait');
    const appName = (await s.repo.findParticipant(app.participant_id))!.displayName;
    expect(waiting.why).toContain(appName);
    await deliver(app, carol);
    expect((await nextFor(host)).do).toBe('advance_stage');
  });

  it('a delivery against an older contract does not count', async () => {
    const id = host.room.id;
    await s.repo.writeBoardSection(
      {
        roomId: id,
        key: 'contract',
        content: 'v1',
        updatedBy: host.participant_id,
        updatedAt: 1,
        basedOn: null,
      },
      0,
    );
    await say(fe, bob, 'FE report', true);
    await say(app, carol, 'App report', true);
    await deliver(fe, bob);
    await deliver(app, carol);
    expect((await nextFor(host)).do).toBe('advance_stage');
    await s.repo.writeBoardSection(
      {
        roomId: id,
        key: 'contract',
        content: 'v2',
        updatedBy: host.participant_id,
        updatedAt: 2,
        basedOn: null,
      },
      1,
    );
    const stale = await nextFor(host);
    expect(stale.do).toBe('wait');
  });
});
