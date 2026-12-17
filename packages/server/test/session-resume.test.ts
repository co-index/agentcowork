import type { JoinResult, WaitResult } from '@agentcowork/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHub, type Hub } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { HostTokenAuth } from '../src/infra/auth/host-token-auth.js';
import { ANTIGRAVITY_WAIT_CAP_SECONDS } from '../src/services/message-service.js';

const auth = new HostTokenAuth();
let hub: Hub;
let base: string;

beforeEach(async () => {
  hub = createHub(
    loadConfig('host', {
      port: 0,
      bind: '127.0.0.1',
      dbPath: ':memory:',
      waitMaxSeconds: 600,
      heartbeatSeconds: 0,
      webRoot: undefined,
    }),
    auth,
  );
  base = `http://127.0.0.1:${await hub.listen()}`;
});

afterEach(async () => {
  await hub.close();
});

/** A raw Streamable HTTP request, as a client that never re-initializes (dsh, Antigravity) sends it. */
const rpc = (
  body: object,
  sessionId?: string,
  method: 'POST' | 'DELETE' = 'POST',
): Promise<Response> =>
  fetch(`${base}/mcp`, {
    method,
    headers: {
      authorization: `Bearer ${auth.token}`,
      ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    },
    body: method === 'POST' ? JSON.stringify(body) : undefined,
  });

async function toolResult<T>(res: Response): Promise<T> {
  const text = await res.text();
  // A resumed session's first response also carries a tools/list_changed notification.
  const events = [...text.matchAll(/data: (.*)/g)].map(
    (m) => JSON.parse(m[1]!) as { result?: { content: { text: string }[] } },
  );
  const payload = events.find((e) => e.result)!;
  return JSON.parse(payload.result!.content[0]!.text) as T;
}

const callTool = (sessionId: string, name: string, args: object, id = 2) =>
  rpc({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }, sessionId);

describe('resuming a session the hub forgot (design 9.1)', () => {
  it('serves tool calls on an unknown session id instead of 404', async () => {
    const created = await toolResult<JoinResult>(
      await callTool('forgotten-session-0001', 'room_create', { title: 'resume', role: 'backend' }),
    );
    expect(created.participant_id).toMatch(/^p_/);

    // Same id again reaches the same (now known) session.
    const again = await callTool('forgotten-session-0001', 'msg_list', {
      room: created.room.slug,
      participant_id: created.participant_id,
      after_seq: 0,
    });
    expect(again.status).toBe(200);
    expect(await again.text()).toContain('messages');
  });

  it('resumes a forgotten session once when requests arrive together', async () => {
    const results = await Promise.all(
      [1, 2, 3].map((id) =>
        rpc({ jsonrpc: '2.0', id, method: 'tools/list' }, 'forgotten-session-0006'),
      ),
    );
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    await Promise.all(results.map((r) => r.text()));
    const created = await toolResult<JoinResult>(
      await callTool('forgotten-session-0006', 'room_create', { title: 'once', role: 'backend' }),
    );
    // One session drives the member: its DELETE marks it offline.
    expect((await rpc({}, 'forgotten-session-0006', 'DELETE')).status).toBe(200);
    await new Promise((r) => setTimeout(r, 50));
    expect((await hub.services.repo.findParticipant(created.participant_id))?.status).toBe(
      'offline',
    );
  });

  it('does not push tools/list_changed to a resumed client (dsh dropped tools on it)', async () => {
    const res = await callTool('forgotten-session-0007', 'room_list', {});
    expect(await res.text()).not.toContain('notifications/tools/list_changed');
  });

  it('still answers 404 to a DELETE of an unknown session and rejects odd ids', async () => {
    expect((await rpc({}, 'forgotten-session-0002', 'DELETE')).status).toBe(404);
    expect((await callTool('bad id!', 'room_list', {})).status).toBe(404);
  });

  it('does not let initialize pin an unknown session id', async () => {
    const res = await rpc(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'raw', version: '0' },
        },
      },
      'forgotten-session-0003',
    );
    expect(res.status).toBe(400);
  });

  it('a client DELETE on a resumed session marks its participant offline', async () => {
    const created = await toolResult<JoinResult>(
      await callTool('forgotten-session-0004', 'room_create', { title: 'bye', role: 'backend' }),
    );
    expect((await rpc({}, 'forgotten-session-0004', 'DELETE')).status).toBe(200);
    await new Promise((r) => setTimeout(r, 50));
    const p = await hub.services.repo.findParticipant(created.participant_id);
    expect(p?.status).toBe('offline');
  });

  it.each([
    ['antigravity', 240, ANTIGRAVITY_WAIT_CAP_SECONDS],
    ['claude-code', undefined, 120],
    ['claude-code', 240, 120],
    ['claude-code', 12, 12],
    ['codex', 240, 240],
  ] as const)(
    'caps resumed %s waits (%s seconds) without a handshake',
    async (name, requested, cap) => {
      const created = await toolResult<JoinResult>(
        await callTool('forgotten-session-0005', 'room_create', {
          title: name,
          role: 'backend',
          client: { name },
        }),
      );
      const register = vi
        .spyOn(hub.services.waits, 'register')
        .mockImplementation(() => ({ promise: Promise.resolve('timeout'), cancel: () => {} }));
      try {
        const res = await toolResult<WaitResult>(
          await callTool('forgotten-session-0005', 'msg_wait', {
            room: created.room.slug,
            participant_id: created.participant_id,
            after_seq: created.sync.current_seq,
            timeout_seconds: requested,
          }),
        );
        expect(res.timed_out).toBe(true);
        expect(register.mock.calls[0]![0].timeoutMs).toBe(cap * 1000);
      } finally {
        register.mockRestore();
      }
    },
  );
});
