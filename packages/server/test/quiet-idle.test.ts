import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import {
  ANTIGRAVITY_WAIT_CAP_SECONDS,
  clientWaitCapSeconds,
  CURSOR_WAIT_CAP_SECONDS,
} from '../src/services/message-service.js';
import { alice, bob, closeServices, makeServices, post, roomWithTwo } from './helpers.js';

const QUIET_MS = 60;
const IDLE_MS = 10_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('clientWaitCapSeconds', () => {
  it('recognizes Claude Code handshake and reported names without capping other clients', () => {
    for (const name of ['claude-code', 'Claude Code', 'claude_code', 'Claude-CLI']) {
      expect(clientWaitCapSeconds(name)).toBe(120);
    }
  });

  it('caps cursor clients under their 60 s request timeout, case-insensitively', () => {
    expect(CURSOR_WAIT_CAP_SECONDS).toBe(50);
    for (const name of ['cursor', 'cursor-agent', 'cursor-vscode', 'Cursor']) {
      expect(clientWaitCapSeconds(name)).toBe(CURSOR_WAIT_CAP_SECONDS);
    }
    expect(clientWaitCapSeconds('antigravity')).toBe(ANTIGRAVITY_WAIT_CAP_SECONDS);
    expect(clientWaitCapSeconds('codex')).toBeUndefined();
    expect(clientWaitCapSeconds('claude-desktop')).toBeUndefined();
    expect(clientWaitCapSeconds('claude-code-unrelated')).toBeUndefined();
    expect(clientWaitCapSeconds(undefined)).toBeUndefined();
  });
});

describe('quiet idle: an empty wait that is not followed by a call (design 9.1)', () => {
  let s: Services;
  beforeEach(() => {
    s = makeServices({ idleAfterMs: IDLE_MS, quietIdleMs: QUIET_MS, waitMaxSeconds: 5 });
  });
  afterEach(() => closeServices(s));

  const activityOf = async (id: string) => s.access.activity((await s.repo.findParticipant(id))!);
  const wait = (id: string, afterSeq: number, timeout = 0.05) =>
    s.messages.wait(bob, {
      room: 'REQ-1',
      participant_id: id,
      after_seq: afterSeq,
      timeout_seconds: timeout,
    });

  it('reads idle after quietIdleMs, announced once; a new call clears it', async () => {
    const { guest } = await roomWithTwo(s);
    const id = guest.participant_id;
    const events: string[] = [];
    s.bus.subscribe((e) => {
      if (e.type === 'participant.updated' && e.participantId === id) events.push(e.type);
    });
    const res = await wait(id, guest.sync.current_seq);
    expect(res.next_action.do).toBe('wait');
    expect(await activityOf(id)).toBe('working');

    await sleep(QUIET_MS + 40);
    expect(await activityOf(id)).toBe('idle');
    const before = events.length;
    await s.access.announceIdle();
    await s.access.announceIdle();
    expect(events.length).toBe(before + 1);

    // Any call clears it, and a new wait reads listening. msg_list / board_get do it through
    // touchDriven (see presence-session.test.ts for the real MCP calls).
    await s.messages.list({ room: 'REQ-1' });
    await s.access.touchDriven(bob, [id], 'REQ-1');
    expect(await activityOf(id)).toBe('working');
    const again = wait(id, res.sync.current_seq, 5);
    await sleep(QUIET_MS + 40);
    expect(await activityOf(id)).toBe('listening');
    s.waits.dispose();
    await again.catch(() => undefined);
  });

  it('stays working until idleAfterMs when the wait returned messages', async () => {
    const { host, guest } = await roomWithTwo(s);
    const id = guest.participant_id;
    await post(s, alice, host, host.sync, 'hello @frontend', { mentions: ['frontend'] });
    const res = await wait(id, guest.sync.current_seq);
    expect(res.messages.length).toBeGreaterThan(0);
    await sleep(QUIET_MS + 40);
    expect(await activityOf(id)).toBe('working');
    await s.access.announceIdle();
  });

  it('stays working when next_action is not wait', async () => {
    const { host, guest } = await roomWithTwo(s);
    const id = guest.participant_id;
    await post(s, alice, host, host.sync, 'frontend, which format?', {
      kind: 'question',
      mentions: ['frontend'],
    });
    // The question is owed, so next_action is answer even on an empty wait.
    const res = await wait(id, await s.repo.currentSeq((await s.repo.findRoom('REQ-1'))!.id));
    expect(res.messages).toHaveLength(0);
    expect(res.next_action.do).toBe('answer');
    await sleep(QUIET_MS + 40);
    expect(await activityOf(id)).toBe('working');
  });
});
