import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  call,
  cleanup,
  connect,
  GOOD,
  isReleased,
  listening,
  LONG,
  memberView,
  scenario,
  startGuarding,
  startHub,
  until,
} from './guardian-support.js';

afterEach(cleanup);

describe('temporary listener recovery boundaries', () => {
  it('interrupts an old foreground wait and wakes a non-host guardian on a board change', async () => {
    const { base, hub } = await startHub();
    const { be, fe, slug } = await scenario(base);
    const previous = fe.wait({ timeout_seconds: 15 });
    await until(async () => hub.services.access.isWaiting(fe.id));
    const { guard, d } = await startGuarding(base, fe);
    expect((await previous).error).toBe('FORBIDDEN');
    const w = guard.wait({ only_when_mentioned: true }, LONG);
    await until(() => listening(fe, d));
    expect((await fe.wait()).error).toBe('FORBIDDEN');
    expect((await guard.wait({ timeout_seconds: 1 })).error).toBe('TOO_MANY');
    expect(hub.services.waits.waiterCount()).toBe(1);
    const changed = await be.tool('board_update', {
      key: 'contract',
      content: GOOD + '\nVersion two',
      base_version: 1,
    });
    expect(changed.version).toBe(2);
    const notice = await w;
    expect(notice.timed_out).toBe(false);
    expect(notice.next_action.do).toBe('wait');
    expect(notice.feedback_check).toBeUndefined();
    const board = await call(guard.client, 'board_get', { room: slug, keys: ['contract'] });
    expect(board.sections.contract.version).toBe(2);
    const before = (await hub.services.repo.findParticipant(fe.id))!;
    const poll = await fe.handoff({ action: 'status', token: d.handoff.reclaim_token });
    expect(poll.handoff.approval_valid).toBe(false);
    expect(poll.sync.reply_token).toBe('');
    expect(poll.recent_messages).toEqual([]);
    const after = (await hub.services.repo.findParticipant(fe.id))!;
    expect(after.lastSeenAt).toBe(before.lastSeenAt);
    expect(after.lastSeenSeq).toBe(before.lastSeenSeq);
    const back = await fe.handoff({ action: 'reclaim', token: d.handoff.reclaim_token });
    expect(back.board_summary.contract.version).toBe(2);
    expect(back.handoff.since_seq).toBe(d.handoff.since_seq);
    expect((await memberView(base, fe)).development.contract_version).toBe(1);
    expect((await fe.post('stale proof', { reply_token: guard.sync!.reply_token })).error).toBe(
      'TOKEN_INVALID',
    );
    expect((await fe.post('updated after review')).error).toBeUndefined();
  });

  it('preserves the host and pending questions across loss of a guardian without waiting for its response', async () => {
    const { base, hub } = await startHub();
    const { be, fe, slug } = await scenario(base);
    await be.approve(1);
    expect((await be.start(1)).error).toBeUndefined();
    await fe.wait({ after_seq: 0 });
    const { guard, d } = await startGuarding(base, be);
    const stalled = guard.wait({}, LONG).catch(() => undefined);
    await until(() => listening(be, d));
    await (guard.client.transport as StreamableHTTPClientTransport).terminateSession();
    await until(async () => (await memberView(base, be)).listener.state === 'interrupted');
    const q = await fe.post('Need a decision', { kind: 'question', mentions: [be.id] });
    expect(q.seq).toBeGreaterThan(0);
    const back = await be.handoff({ action: 'reclaim', token: d.handoff.reclaim_token });
    expect(back.room.host.participant_id).toBe(be.id);
    expect(back.pending_questions.some((m: { seq: number }) => m.seq === q.seq)).toBe(true);
    const active = be.wait({ timeout_seconds: 5 });
    await until(async () => hub.services.access.isWaiting(be.id));
    expect((await memberView(base, be)).listener.state).toBe('primary');
    expect((await fe.post('primary check')).error).toBeUndefined();
    expect(
      (await active).messages.some((m: { content: string }) => m.content === 'primary check'),
    ).toBe(true);
    expect(
      await hub.services.repo.listParticipants((await hub.services.repo.findRoom(slug))!.id),
    ).toHaveLength(2);
    await guard.client.close();
    void stalled;
  });

  it('keeps planned round trips out of reconnect feedback and rejects mismatched sessions', async () => {
    const { base, hub } = await startHub();
    const { fe, slug } = await scenario(base);
    for (let i = 0; i < 5; i++) {
      const { d, guard } = await startGuarding(base, fe);
      const other = await connect(base);
      expect(
        isReleased(
          await call(other, 'msg_wait', {
            room: slug,
            participant_id: fe.id,
            after_seq: 0,
            guard_token: guard.token,
          }),
        ),
      ).toBe(true);
      expect((await fe.handoff({ action: 'reclaim' }, guard.client)).error).toBe('FORBIDDEN');
      const pending = guard.wait({}, LONG);
      await until(() => listening(fe, d));
      expect((await fe.handoff({ action: 'reclaim' })).handoff.state).toBe('primary');
      expect(isReleased(await pending)).toBe(true);
      await (guard.client.transport as StreamableHTTPClientTransport).terminateSession();
      expect((await memberView(base, fe)).status).toBe('online');
      expect((await fe.post(`round ${i}`)).error).toBeUndefined();
    }
    expect((await hub.services.feedback.list({})).open_count).toBe(0);
  });
});
