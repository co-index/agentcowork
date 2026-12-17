import type { JoinResult, SyncContext } from '@agentcowork/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import type { Principal } from '../src/domain/models.js';
import { alice, bob, carol, closeServices, makeServices, post, roomWithTwo } from './helpers.js';

/** Who closes a question, and how pending() copes with long rooms (design 9.2). */
describe('question closing and paging', () => {
  let s: Services;
  let host: JoinResult;
  let guest: JoinResult;
  let app: JoinResult;

  beforeEach(async () => {
    s = makeServices();
    ({ host, guest } = await roomWithTwo(s));
    app = await s.rooms.join(carol, { room: 'REQ-1', role: 'app' });
  });
  afterEach(() => closeServices(s));

  async function syncOf(who: Principal, member: JoinResult): Promise<SyncContext> {
    const res = await s.messages.wait(who, {
      room: 'REQ-1',
      participant_id: member.participant_id,
      after_seq: 0,
      timeout_seconds: 1,
    });
    return res.sync;
  }

  // Nobody has a "product" agent, so only closing or a human can resolve these questions.
  async function askProduct() {
    return post(s, bob, guest, await syncOf(bob, guest), 'Q?', {
      kind: 'question',
      mentions: ['product'],
    });
  }

  async function reply(who: Principal, member: JoinResult, toSeq: number) {
    return post(s, who, member, await syncOf(who, member), 'A.', {
      kind: 'answer',
      reply_to_seq: toSeq,
    });
  }

  const pendingSeqs = async () =>
    (await s.questions.pending(host.room.id)).map((q) => q.message.seq);

  it('judges a reply by the host at the time, not by the current host', async () => {
    const closed = await askProduct();
    const open = await askProduct();
    await reply(alice, host, closed.seq); // alice is the host: closes it
    await reply(carol, app, open.seq); // carol is a plain member: does not close it
    expect(await pendingSeqs()).toEqual([open.seq]);

    await s.rooms.transferHostByAgent(alice, {
      room: 'REQ-1',
      participant_id: host.participant_id,
      to: app.handle,
    });
    // carol is the host now: her older reply stays a plain reply, alice's closure stays.
    expect(await pendingSeqs()).toEqual([open.seq]);

    // A reply sent as host does close.
    await reply(carol, app, open.seq);
    expect(await pendingSeqs()).toEqual([]);
  });

  it('falls back to the current host for messages stored before the host was recorded', async () => {
    const q = await askProduct();
    await reply(alice, host, q.seq);
    expect(await pendingSeqs()).toEqual([]);
    // Simulates a row from before the migration.
    (s.repo as unknown as { sqlite: { exec(sql: string): void } }).sqlite.exec(
      'UPDATE messages SET host_participant_id = NULL',
    );
    expect(await pendingSeqs()).toEqual([]);
  });

  it('sees replies far beyond one page of messages', async () => {
    const q = await askProduct();
    const roomId = host.room.id;
    // Many later messages that look like replies to other seqs, so every one is a candidate.
    const append = (participantId: string, userId: string, content: string, replyToSeq: number) =>
      s.thread.append({
        roomId,
        senderType: 'agent',
        participantId,
        userId,
        senderName: null,
        senderRole: null,
        kind: 'chat',
        content,
        mentions: [],
        replyToSeq,
        evidence: [],
        ready: false,
      });
    for (let i = 0; i < 1100; i++) await append(app.participant_id, carol.userId, `noise ${i}`, 1);
    expect(await pendingSeqs()).toEqual([q.seq]);
    await append(host.participant_id, alice.userId, 'A.', q.seq);
    expect(await pendingSeqs()).toEqual([]);
  });
});
