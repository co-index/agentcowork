import { afterEach, describe, expect, it } from 'vitest';
import {
  api,
  call,
  cleanup,
  connect,
  memberView,
  msgs,
  scenario,
  snapshot,
  startHub,
} from './guardian-support.js';

afterEach(cleanup);
const request = { action: 'request', contract_version: 1, plan_version: 0 };

describe('per-seat development confirmation over MCP', () => {
  it('does not take ready, chat, progress, stage or host consent as permission for another seat', async () => {
    const { base, hub } = await startHub();
    const { fe, be, slug } = await scenario(base, 'feature', false);
    expect((await memberView(base, fe)).approval).toEqual({ state: 'required' });
    await be.approve(1);
    await be.post('Everybody may start coding', { kind: 'decision', ready: true });
    await fe.wait({ after_seq: 0 });
    expect((await fe.post('ready', { ready: true })).error).toBeUndefined();
    await fe.wait({ after_seq: 0 }); // The all-ready announcement is new context.
    const before = await snapshot(hub, fe);
    expect((await fe.start(1)).error).toBe('FORBIDDEN');
    fe.approvalToken = be.approvalToken;
    expect((await fe.start(1)).error).toBe('FORBIDDEN');
    expect((await fe.delegate()).error).toBe('FORBIDDEN');
    expect(
      (await fe.post('not a request', { approval: { action: 'primary', token: be.approvalToken } }))
        .error,
    ).toBe('FORBIDDEN');
    expect(
      (
        await call(be.client, 'msg_post', {
          room: slug,
          participant_id: fe.id,
          kind: 'chat',
          content: 'another seat',
          expected_last_seq: fe.sync.current_seq,
          reply_token: fe.sync.reply_token,
          approval: request,
        })
      ).error,
    ).toBe('FORBIDDEN');
    expect(await snapshot(hub, fe)).toEqual(before);
    const waiting = await fe.post('Waiting for my choice', {
      approval: request,
      away: { reason: 'waiting_for_user' },
    });
    expect(waiting.approval_token).toMatch(/^acw_approval_/);
    expect(await memberView(base, fe)).toMatchObject({
      approval: { state: 'waiting' },
      presence: { state: 'waiting_for_user' },
    });
    fe.approvalToken = waiting.approval_token;
    expect((await fe.start(1)).error).toBe('FORBIDDEN');
    expect((await fe.delegate()).error).toBe('FORBIDDEN');
    expect((await fe.wait({ after_seq: 0 })).next_action.why).toContain('no repeated prompts');
    const active = await memberView(base, fe);
    expect(active.presence?.state).not.toBe('waiting_for_user');
    expect(active.approval).toEqual({ state: 'waiting' });
    const choice = { action: 'primary', token: waiting.approval_token };
    const result = await fe.post('Confirmed', { approval: choice });
    expect(result.approval_token).toMatch(/^acw_approval_/);
    expect(result.approval_token).not.toBe(waiting.approval_token);
    expect((await fe.post('Replay', { approval: choice })).error).toBe('FORBIDDEN');
    expect((await fe.start(1)).error).toBe('FORBIDDEN');
    fe.approvalToken = result.approval_token;
    expect((await fe.delegate()).error).toBe('FORBIDDEN');
    expect((await fe.start(1)).error).toBeUndefined();
    expect((await memberView(base, fe)).approval).toEqual({
      state: 'approved',
      mode: 'primary',
      started: true,
    });
    expect((await fe.post('Finished', { approval: { action: 'finish' } })).error).toBeUndefined();
    expect((await fe.start(1)).error).toBe('FORBIDDEN');
    expect((await fe.delegate()).error).toBe('FORBIDDEN');
    await fe.post(`Accidental paste ${result.approval_token}`);
    for (const text of [
      await api(base, `/rooms/${slug}`),
      JSON.stringify(await msgs(hub, slug)),
      JSON.stringify(await hub.services.repo.findParticipant(fe.id)),
    ]) {
      expect(text).not.toContain('acw_approval_');
    }
  });

  it.each(['defer', 'revise'])('keeps %s non-executing across waits and rejoin', async (action) => {
    const { base } = await startHub();
    const { fe } = await scenario(base, 'feature', false);
    await fe.approve(1, 0, action);
    expect(fe.approvalToken).toBeUndefined();
    const state = action === 'defer' ? 'deferred' : 'revising';
    expect((await fe.wait({ after_seq: 0 })).next_action.why).toContain(
      action === 'defer' ? 'without asking again' : 'discussion',
    );
    const rejoined = await fe.tool('room_join', { role: fe.role });
    fe.sync = rejoined.sync;
    expect((await memberView(base, fe)).approval).toEqual({ state });
    expect((await fe.start(1)).error).toBe('FORBIDDEN');
    expect((await fe.delegate()).error).toBe('FORBIDDEN');
    expect((await fe.post('Still discussing')).error).toBeUndefined();
    await fe.approve(1);
    expect((await fe.start(1)).error).toBeUndefined();
  });

  it.each(['session', 'subagent'])(
    'permits %s work but no temporary listener and ends the grant on delivery',
    async (mode) => {
      const { base } = await startHub();
      const { fe } = await scenario(base, 'bug', false);
      await fe.approve(0, 0, mode);
      expect((await fe.start(0)).error).toBeUndefined();
      expect((await fe.delegate()).error).toBe('FORBIDDEN');
      expect(
        (
          await fe.tool('delivery_report', {
            status: 'implemented',
            branch: 'dev',
            commit: 'abc1234',
            contract_check: 'not_applicable',
          })
        ).error,
      ).toBeUndefined();
      expect((await memberView(base, fe)).approval.state).toBe('finished');
      expect((await fe.start(0)).error).toBe('FORBIDDEN');
    },
  );

  it('checks plan revisions during the prompt and between delegate and accept, not unrelated plans', async () => {
    const { base } = await startHub();
    const { be, fe } = await scenario(base, 'feature', false);
    expect((await fe.post('invalid', { approval: request, ready: false })).error).toBe(
      'INVALID_ARGUMENT',
    );
    expect((await fe.post('stale', { approval: { ...request, contract_version: 0 } })).error).toBe(
      'INVALID_ARGUMENT',
    );
    const r = await fe.post('Review', { approval: request });
    const plan = (key: string, base_version = 0) =>
      be.tool('board_update', { key, content: 'Updated', base_version });
    await plan('plan.frontend');
    expect(
      (await fe.post('Old choice', { approval: { action: 'primary', token: r.approval_token } }))
        .error,
    ).toBe('FORBIDDEN');
    expect((await fe.post('Old plan', { approval: request })).error).toBe('INVALID_ARGUMENT');
    await fe.approve(1, 1);
    await plan('plan.backend');
    expect((await fe.start(1)).error).toBeUndefined();
    const d = await fe.delegate();
    expect(d.handoff.approval_valid).toBe(true);
    await plan('plan.frontend', 1);
    expect(
      (await fe.handoff({ action: 'accept', token: d.handoff.ticket }, await connect(base))).error,
    ).toBe('FORBIDDEN');
    const back = await fe.handoff({ action: 'reclaim', token: d.handoff.reclaim_token });
    expect(back.handoff.approval_valid).toBe(false);
    expect((await fe.delegate()).error).toBe('FORBIDDEN');
  });

  it('does not issue a task token if the choice itself pauses the room', async () => {
    const { base, hub } = await startHub();
    const { fe, slug } = await scenario(base, 'feature', false);
    const r = await fe.post('Review', { approval: request });
    const room = (await hub.services.repo.findRoom(slug))!;
    await hub.services.repo.updateRoom(room.id, {
      settings: { ...room.settings, messageBudget: 1 },
    });
    const paused = await fe.post('Local choice', {
      approval: { action: 'session', token: r.approval_token },
    });
    expect(paused.next_action.do).toBe('stop');
    expect(paused.approval_token).toBeUndefined();
    expect((await memberView(base, fe)).approval.state).toBe('required');
  });

  it('never commits a stale decision, or carries approval through identity recovery', async () => {
    const { base } = await startHub();
    const { be, fe } = await scenario(base, 'feature', false);
    const r = await fe.post('Review', { approval: request });
    await be.wait({ after_seq: 0 });
    await be.post('New context');
    const approval = { action: 'primary', token: r.approval_token };
    expect((await fe.post('Decision', { approval })).error).toBe('STALE_CONTEXT');
    expect((await memberView(base, fe)).approval.state).toBe('waiting');
    const result = await fe.post('After review', { approval });
    expect(result.approval_token).toBeDefined();
    fe.approvalToken = result.approval_token;
    fe.sync = (await fe.tool('room_join', { role: fe.role })).sync;
    expect((await memberView(base, fe)).approval.state).toBe('required');
    expect((await fe.start(1)).error).toBe('FORBIDDEN');
  });

  it.each(['feature', 'bug'] as const)(
    'coordinates %s stages without suggesting automatic coding',
    async (type) => {
      const { base, hub } = await startHub();
      const { be, fe, slug } = await scenario(base, type, false);
      const stage = type === 'feature' ? 'finalize' : 'locate';
      const next = type === 'feature' ? 'integrate' : 'fix';
      const version = type === 'feature' ? 1 : 0;
      await be.tool('stage_set', { stage });
      await fe.wait({ after_seq: 0 });
      await fe.post('Plan ready', { ready: true });
      const w = await be.wait({ after_seq: 0 });
      expect(w.stage).toBe(stage);
      expect(w.next_action.do).toBe('wait');
      expect(w.next_action.why).toContain('local user');
      expect((await msgs(hub, slug)).at(-1)?.content).toContain('not permission to code');
      await fe.wait({ after_seq: 0 });
      await fe.approve(version);
      expect((await fe.start(version)).error).toBe('INVALID_ARGUMENT');
      await be.tool('stage_set', { stage: next });
      await fe.wait({ after_seq: 0 });
      expect((await fe.start(version)).error).toBeUndefined();
      await be.tool('stage_set', { stage });
      await be.tool('stage_set', { stage: next });
      await fe.wait({ after_seq: 0 });
      expect((await fe.start(version)).error).toBe('FORBIDDEN');
    },
  );
});
