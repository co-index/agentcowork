import { existsSync, readFileSync } from 'node:fs';
import type { MessageView } from '@agentcowork/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  Guard,
  LONG,
  api,
  call,
  cleanup,
  snapshot,
  type Json,
  guardToken,
  isReleased,
  listening,
  memberView,
  msgs,
  reconnects,
  scenario,
  startGuarding,
  startHub,
  tempDb,
  until,
} from './guardian-support.js';

/** Temporary guardian handoff (design 12.5): limits, old clients, shared session and restarts. */

afterEach(cleanup);

describe('guardian limits', () => {
  it('lets the guardian read, wait and chat only; everything else is refused and changes nothing', async () => {
    const { base, hub } = await startHub();
    const { be, fe } = await scenario(base);
    const { d, guard } = await startGuarding(base, fe);
    await guard.wait({ timeout_seconds: 1 }); // gets a sync
    const w = guard.wait({}, LONG);
    await until(() => listening(fe, d));
    await be.post('wake');
    await w;
    const before = await snapshot(hub, fe);
    const refused = async (p: Promise<Json>) => {
      const res = await p;
      expect(res.error).toBeDefined();
    };

    await refused(guard.post('ready now', { ready: true }));
    await refused(guard.post('stepping away', { away: { reason: 'waiting_for_user' } }));
    await refused(guard.post('approval', { approval: { action: 'finish' } }));
    await refused(guard.post('progress', { development: { status: 'developing' } }));
    await refused(guard.post('a question', { kind: 'question' }));
    await refused(guard.post('a report', { kind: 'report' }));
    const g = { guard_token: guard.token };
    const ask = (name: string, args: Json) =>
      call(guard.client, name, { room: fe.slug, participant_id: fe.id, ...g, ...args });
    await refused(ask('board_update', { key: 'test_plan', content: 'rewritten', base_version: 1 }));
    await refused(ask('stage_set', { stage: 'verify' }));
    await refused(ask('host_transfer', { to: fe.id }));
    await refused(ask('member_remove', { target: be.id, reason: 'nope' }));
    await refused(
      ask('delivery_report', {
        status: 'deployed',
        branch: 'x',
        commit: 'abc1234def',
        deploy_env: 'test',
        contract_check: 'not_applicable',
      }),
    );
    await refused(ask('room_leave', { summary: 'bye' }));
    await refused(ask('room_join', { room: fe.slug, role: 'frontend' }));
    expect(await snapshot(hub, fe)).toEqual(before);

    // Still working afterwards: chat and a reply are allowed.
    expect((await guard.post('still fine')).error).toBeUndefined();
  });

  it('leaves seats that never enabled a handoff untouched', async () => {
    const { base, hub } = await startHub();
    const { slug, be, fe } = await scenario(base);
    // Old clients know no guard_token or handoff: the protocol is unchanged for them.
    expect((await be.wait({ after_seq: be.sync.current_seq })).error).toBeUndefined();
    expect((await be.post('old client post')).error).toBeUndefined();
    // A guard_token on a seat without a handoff is refused and cannot act for the seat.
    const fake = await call(be.client, 'msg_post', {
      room: slug,
      participant_id: be.id,
      guard_token: 'made-up',
      content: 'forged',
      kind: 'chat',
      expected_last_seq: be.sync.current_seq,
      reply_token: be.sync.reply_token,
    });
    expect(fake.error).toBeDefined();
    expect((await msgs(hub, slug)).some((m) => m.content === 'forged')).toBe(false);

    // Ordinary rejoin still says so; a handoff round trip does not.
    const base0 = await reconnects(hub, slug);
    const d = await fe.delegate();
    await fe.handoff({ action: 'reclaim', token: d.handoff.reclaim_token });
    expect(await reconnects(hub, slug)).toBe(base0);
    await call(be.client, 'room_join', {
      room: slug,
      role: 'backend',
      owner: 'backend',
      participant_id: be.id,
    });
    expect(await reconnects(hub, slug)).toBe(base0 + 1);
  });

  it('shares one seat and one MCP session between primary and guardian, with many round trips', async () => {
    const { base, hub } = await startHub();
    const { slug, be, fe } = await scenario(base);
    const before = await reconnects(hub, slug);
    for (let i = 0; i < 3; i++) {
      const d = await fe.delegate(); // each round re-authorised with the newest sync
      expect(d.error).toBeUndefined();
      const accepted = await fe.handoff({ action: 'accept', token: d.handoff.ticket }); // same session
      expect(accepted.error).toBeUndefined();
      const guard = new Guard(fe, fe.client, guardToken(accepted), d.handoff.since_seq);
      const w = guard.wait();
      await until(() => listening(fe, d));
      await be.post(`round ${i}`);
      expect((await w).messages.some((m: MessageView) => m.content === `round ${i}`)).toBe(true);
      expect((await guard.post(`guard ${i}`)).error).toBeUndefined();
      const pending = guard.wait({}, LONG);
      await until(() => listening(fe, d));
      expect(
        (await fe.handoff({ action: 'reclaim', token: d.handoff.reclaim_token })).error,
      ).toBeUndefined();
      expect(isReleased(await pending)).toBe(true);
      const resumed = await fe.wait({ after_seq: d.handoff.since_seq });
      expect(resumed.sync).toBeDefined();
      expect((await fe.post(`primary ${i}`)).error).toBeUndefined();
      await be.wait({ after_seq: be.sync.current_seq });
    }
    expect(await reconnects(hub, slug)).toBe(before);
  });
});

describe('guardian across a hub restart', () => {
  it('shows interrupted, lets the guardian retry or the primary reclaim, and never stores credentials', async () => {
    const path = tempDb();
    const first = await startHub(path);
    const { slug, be, fe } = await scenario(first.base);
    const { d, guard } = await startGuarding(first.base, fe);
    const secrets = [
      fe.approvalToken,
      d.handoff.ticket,
      d.handoff.reclaim_token,
      guard.token,
    ] as string[];
    const stuck = guard.wait({}, LONG).catch(() => undefined);
    await until(() => listening(fe, d));
    expect((await memberView(first.base, fe)).listener.state).toBe('guardian');
    const sawLeak = async (text: string) => secrets.some((s) => text.includes(s));

    await first.hub.close();
    await stuck;
    const second = await startHub(path, first.port);
    // No real wait is running any more.
    await until(async () => (await memberView(second.base, fe)).listener.state === 'interrupted');
    expect(
      (await fe.handoff({ action: 'status', token: d.handoff.reclaim_token })).handoff.listening,
    ).toBe(false);

    expect((await memberView(second.base, fe)).approval.state).toBe('required');
    // The guardian retries with the same guard_token and listens again.
    const retry = guard.wait({}, LONG);
    await until(() => listening(fe, d));
    expect((await memberView(second.base, fe)).listener.state).toBe('guardian');
    expect(
      (await fe.handoff({ action: 'status', token: d.handoff.reclaim_token })).handoff
        .approval_valid,
    ).toBe(false);
    await be.post('after restart');
    expect((await retry).messages.some((m: MessageView) => m.content === 'after restart')).toBe(
      true,
    );
    expect((await guard.post('guardian after restart')).error).toBeUndefined();

    // Nothing the Hub shows or stores carries a credential.
    expect(await sawLeak(await api(second.base, `/rooms/${slug}`))).toBe(false);
    expect(await sawLeak(await api(second.base, `/rooms/${slug}/messages`))).toBe(false);
    expect(await sawLeak(JSON.stringify(await msgs(second.hub, slug)))).toBe(false);
    expect(
      await sawLeak(JSON.stringify(await call(be.client, 'msg_list', { room: slug, limit: 100 }))),
    ).toBe(false);

    // A restart with the guardian idle: the primary takes over at any time.
    const pending = guard.wait({}, LONG);
    await until(() => listening(fe, d));
    await second.hub.close();
    await pending.catch(() => undefined);
    const third = await startHub(path, first.port);
    expect(
      (await fe.handoff({ action: 'reclaim', token: d.handoff.reclaim_token })).error,
    ).toBeUndefined();
    expect(isReleased(await guard.wait({ timeout_seconds: 1 }))).toBe(true);
    expect((await memberView(third.base, fe)).listener.state).toBe('primary');
    expect((await fe.delegate()).error).toBe('FORBIDDEN');
    expect(await reconnects(third.hub, slug)).toBe(0);

    await third.hub.close();
    for (const f of [path, `${path}-wal`, `${path}-shm`]) {
      if (existsSync(f)) expect(await sawLeak(readFileSync(f).toString('latin1'))).toBe(false);
    }
  });
});
