import type { JoinResult } from '@agentcowork/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHub, type Hub } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { HostTokenAuth } from '../src/infra/auth/host-token-auth.js';

const auth = new HostTokenAuth();
let hub: Hub;
let base: string;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(async () => {
  hub = createHub(
    loadConfig('host', {
      port: 0,
      bind: '127.0.0.1',
      dbPath: ':memory:',
      waitMaxSeconds: 600,
      heartbeatSeconds: 0,
      quietIdleSeconds: 30,
      webRoot: undefined,
    }),
    auth,
  );
  base = `http://127.0.0.1:${await hub.listen()}`;
});
afterEach(() => hub.close());

const rpc = (body: object, sessionId: string, method: 'POST' | 'DELETE' = 'POST') =>
  fetch(`${base}/mcp`, {
    method,
    headers: {
      authorization: `Bearer ${auth.token}`,
      ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      accept: 'application/json, text/event-stream',
      'mcp-session-id': sessionId,
    },
    body: method === 'POST' ? JSON.stringify(body) : undefined,
  });

async function call<T>(sessionId: string, name: string, args: object): Promise<T> {
  const res = await rpc(
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } },
    sessionId,
  );
  const text = await res.text();
  const events = [...text.matchAll(/data: (.*)/g)].map(
    (m) => JSON.parse(m[1]!) as { result?: { content: { text: string }[] } },
  );
  return JSON.parse(events.find((e) => e.result)!.result!.content[0]!.text) as T;
}

const activityOf = async (id: string) =>
  hub.services.access.activity((await hub.services.repo.findParticipant(id))!);

describe('presence through real MCP calls', () => {
  for (const tool of ['msg_list', 'board_get'] as const) {
    it(`${tool} ends a quiet spell, so a host reading history does not read idle`, async () => {
      const host = await call<JoinResult>('presence-session-0001', 'room_create', {
        title: 't',
        role: 'backend',
      });
      const room = host.room.slug;
      const waited = await call<{ next_action: { do: string } }>(
        'presence-session-0001',
        'msg_wait',
        {
          room,
          participant_id: host.participant_id,
          after_seq: host.sync.current_seq,
          timeout_seconds: 1,
        },
      );
      expect(waited.next_action.do).toBe('wait');
      // Backdate the quiet spell instead of sleeping through the 30 s minimum.
      (hub.services.access as unknown as { quietSince: Map<string, number> }).quietSince.set(
        host.participant_id,
        Date.now() - 60_000,
      );
      expect(await activityOf(host.participant_id)).toBe('idle');

      // The Web can see idle before the janitor announced it. It still needs a wake event.
      const changes: string[] = [];
      const unsubscribe = hub.services.bus.subscribe((event) => {
        if (event.type === 'participant.updated') changes.push(event.participantId);
      });
      try {
        await call('presence-session-0001', tool, { room, participant_id: host.participant_id });
        expect(await activityOf(host.participant_id)).toBe('working');
        expect(changes).toEqual([host.participant_id]);
      } finally {
        unsubscribe();
      }
    });
  }

  it('a failing call with a bogus participant does not keep a member "driven"', async () => {
    const host = await call<JoinResult>('presence-session-0002', 'room_create', {
      title: 't',
      role: 'backend',
    });
    const other = await call<JoinResult>('presence-session-0003', 'room_create', {
      title: 'other',
      role: 'backend',
    });
    // Session 3 names session 2's participant in a room it is not part of: rejected, not tracked.
    const bad = await call<{ error?: string }>('presence-session-0003', 'msg_wait', {
      room: other.room.slug,
      participant_id: host.participant_id,
      after_seq: 0,
      timeout_seconds: 1,
    });
    expect(bad.error).toBeDefined();
    await call('presence-session-0003', 'msg_post', {
      room: other.room.slug,
      participant_id: host.participant_id,
      content: 'x',
      kind: 'chat',
      expected_last_seq: 0,
      reply_token: 'bogus',
    });

    expect((await rpc({}, 'presence-session-0002', 'DELETE')).status).toBe(200);
    await sleep(50);
    expect((await hub.services.repo.findParticipant(host.participant_id))?.status).toBe('offline');
  });
});
