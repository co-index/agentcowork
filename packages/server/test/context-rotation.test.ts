import type { JoinResult, NextAction, SyncContext, WaitResult } from '@agentcowork/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHub, type Hub, type Services } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { HostTokenAuth } from '../src/infra/auth/host-token-auth.js';
import { alice, closeServices, makeServices, roomWithTwo } from './helpers.js';

/** Context rotation: the hub counts what it hands a member and says "rotate" (design 12.5). */
const ROTATE_CHARS = 3000;
const BIG = 'x'.repeat(2000);

let hub: Hub;
let baseUrl: string;
const auth = new HostTokenAuth();

beforeAll(async () => {
  hub = createHub(
    loadConfig('host', {
      port: 0,
      bind: '127.0.0.1',
      dbPath: ':memory:',
      waitMaxSeconds: 2,
      heartbeatSeconds: 1,
      rotateChars: ROTATE_CHARS,
    }),
    auth,
  );
  baseUrl = `http://127.0.0.1:${await hub.listen()}`;
});

afterAll(async () => {
  await hub.close();
});

async function connect(): Promise<Client> {
  const client = new Client({ name: 'test-agent', version: '0.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${auth.token}` } },
    }),
  );
  return client;
}

async function call<T = Record<string, unknown>>(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<T & { error?: string }> {
  const res = await client.callTool({ name, arguments: args });
  const content = res.content as { type: string; text: string }[];
  return JSON.parse(content[0]!.text) as T & { error?: string };
}

/** A room with a host and a guest, each on its own MCP session. */
async function twoMembers(title: string) {
  const hostClient = await connect();
  const host = await call<JoinResult>(hostClient, 'room_create', { title, role: 'backend' });
  const guestClient = await connect();
  const guest = await call<JoinResult>(guestClient, 'room_join', {
    room: host.room.slug,
    role: 'frontend',
  });
  return { hostClient, host, guestClient, guest, room: host.room.slug };
}

/** The guest posts a large message; returns the sync to continue from. */
async function guestPosts(
  m: Awaited<ReturnType<typeof twoMembers>>,
  sync: SyncContext,
): Promise<SyncContext> {
  const res = await call<{ seq: number; sync: SyncContext }>(m.guestClient, 'msg_post', {
    room: m.room,
    participant_id: m.guest.participant_id,
    kind: 'chat',
    content: BIG,
    expected_last_seq: sync.current_seq,
    reply_token: sync.reply_token,
  });
  expect(res.error).toBeUndefined();
  return res.sync;
}

const hostWait = (m: Awaited<ReturnType<typeof twoMembers>>, afterSeq: number) =>
  call<WaitResult>(m.hostClient, 'msg_wait', {
    room: m.room,
    participant_id: m.host.participant_id,
    after_seq: afterSeq,
    timeout_seconds: 1,
  });

describe('context meter over MCP', () => {
  it('counts msg_wait content, says rotate past the threshold, and resets on room_join', async () => {
    const m = await twoMembers('rotate wait');
    expect(m.host.next_action.do).not.toBe('rotate');

    let sync = m.guest.sync;
    sync = await guestPosts(m, sync);
    const first = await hostWait(m, m.host.sync.current_seq);
    expect(first.next_action.do).not.toBe('rotate'); // 2000 < 3000
    sync = await guestPosts(m, sync);
    const second = await hostWait(m, first.sync.current_seq);
    expect(second.next_action.do).toBe('rotate');
    expect(second.next_action.why.length).toBeGreaterThan(0);
    expect(second.hint).toContain('rotate');
    // It keeps saying so until the member is restarted.
    expect((await hostWait(m, second.sync.current_seq)).next_action.do).toBe('rotate');

    // The restart: room_join with the same participant_id starts a fresh count.
    const rejoined = await call<JoinResult>(m.hostClient, 'room_join', {
      room: m.room,
      role: 'backend',
      participant_id: m.host.participant_id,
    });
    expect(rejoined.participant_id).toBe(m.host.participant_id);
    expect(rejoined.next_action.do).not.toBe('rotate');
    expect((await hostWait(m, rejoined.sync.current_seq)).next_action.do).not.toBe('rotate');
    await m.hostClient.close();
    await m.guestClient.close();
  });

  it('counts msg_list content for the participants the session drives', async () => {
    const m = await twoMembers('rotate list');
    let sync = m.guest.sync;
    sync = await guestPosts(m, sync);
    await guestPosts(m, sync);
    // The host drives its session (a msg_wait tracks it); msg_list then hands over 4000+ chars.
    const waited = await hostWait(m, 0);
    expect(waited.next_action.do).toBe('rotate'); // msg_wait already handed over both messages
    const rejoined = await call<JoinResult>(m.hostClient, 'room_join', {
      room: m.room,
      role: 'backend',
      participant_id: m.host.participant_id,
    });
    expect(rejoined.recent_messages.length).toBeGreaterThan(0);
    // The join itself handed over 4000+ chars (over the limit), but a fresh member is not rotated
    // again at once: only what it reads after the join can trigger it.
    expect(rejoined.next_action.do).not.toBe('rotate');
    await call(m.hostClient, 'msg_list', { room: m.room });
    const afterList = await hostWait(m, rejoined.sync.current_seq);
    expect(afterList.next_action.do).toBe('rotate'); // msg_list handed over another 4000+
    await m.hostClient.close();
    await m.guestClient.close();
  });

  it('counts board_get section contents', async () => {
    const m = await twoMembers('rotate board');
    const board = await call<{ error?: string }>(m.guestClient, 'board_update', {
      room: m.room,
      participant_id: m.guest.participant_id,
      key: 'todos',
      content: BIG + BIG,
      base_version: 0,
    });
    expect(board.error).toBeUndefined();
    // Fresh count for the host, then it reads the board.
    const rejoined = await call<JoinResult>(m.hostClient, 'room_join', {
      room: m.room,
      role: 'backend',
      participant_id: m.host.participant_id,
    });
    // board_summary excerpts are short, so the join alone stays below the threshold.
    expect(rejoined.next_action.do).not.toBe('rotate');
    const got = await call<{ sections: Record<string, unknown> }>(m.hostClient, 'board_get', {
      room: m.room,
      keys: ['todos'],
    });
    expect(Object.keys(got.sections)).toEqual(['todos']);
    const waited = await hostWait(m, rejoined.sync.current_seq);
    expect(waited.next_action.do).toBe('rotate');
    await m.hostClient.close();
    await m.guestClient.close();
  });
});

describe('next_action rotate', () => {
  let s: Services;
  let host: JoinResult;
  let fe: JoinResult;
  beforeEach(async () => {
    s = makeServices({ rotateChars: 100 });
    ({ host, guest: fe } = await roomWithTwo(s));
  });
  afterEach(() => closeServices(s));

  async function nextFor(member: Pick<JoinResult, 'participant_id'>): Promise<NextAction> {
    const room = (await s.repo.findRoom('REQ-1'))!;
    const members = await s.repo.listParticipants(room.id);
    const self = members.find((m) => m.id === member.participant_id)!;
    return s.nextActions.forMember(room, self, members, {
      owedSeqs: (await s.questions.owedBy(self)).map((m) => m.seq),
    });
  }

  it('never goes to a foreground member, still goes to background and unset ones', async () => {
    for (const [who, mode] of [
      [host, 'foreground'],
      [fe, 'background'],
    ] as const) {
      await s.repo.updateParticipant(who.participant_id, { client: { name: 'agent', mode } });
      s.meter.add(who.participant_id, 201);
    }
    expect((await nextFor(host)).do).not.toBe('rotate');
    expect((await nextFor(fe)).do).toBe('rotate');
    await s.repo.updateParticipant(host.participant_id, { client: { name: 'agent' } });
    expect((await nextFor(host)).do).toBe('rotate');
  });

  it('comes after answer and before everything else, and only for the member over the limit', async () => {
    s.meter.add(host.participant_id, 201);
    expect((await nextFor(host)).do).toBe('rotate');
    expect((await nextFor(fe)).do).not.toBe('rotate');

    // The host owes an answer: answer comes first.
    const room = (await s.repo.findRoom('REQ-1'))!;
    const q = await s.thread.append({
      roomId: room.id,
      senderType: 'agent',
      participantId: fe.participant_id,
      userId: 'u_bob',
      senderName: null,
      senderRole: null,
      kind: 'question',
      content: 'Which format?',
      mentions: [host.participant_id],
      replyToSeq: null,
      evidence: [],
      ready: false,
    });
    expect(await nextFor(host)).toMatchObject({ do: 'answer', seqs: [q.seq] });

    // Paused and finished rooms beat rotate too.
    await s.repo.updateRoom(room.id, { status: 'paused' });
    expect((await nextFor(host)).do).toBe('stop');
    await s.repo.updateRoom(room.id, { status: 'closed' });
    expect((await nextFor(host)).do).toBe('leave');
  });

  it('a join resets the count to what the join handed over', async () => {
    s.meter.add(host.participant_id, 5000);
    expect(s.meter.exceeded(host.participant_id)).toBe(true);
    await s.rooms.join(alice, {
      room: 'REQ-1',
      role: 'backend',
      participant_id: host.participant_id,
    });
    expect(s.meter.total(host.participant_id)).toBeLessThan(5000);
  });
});

describe('rotation disabled', () => {
  it('AGENTCOWORK_ROTATE_CHARS=0 never rotates', async () => {
    expect(loadConfig('host', {}, { AGENTCOWORK_ROTATE_CHARS: '0' }).rotateChars).toBe(0);
    expect(loadConfig('host', {}, {}).rotateChars).toBe(150_000);
    expect(() => loadConfig('host', {}, { AGENTCOWORK_ROTATE_CHARS: '-1' })).toThrow(
      /ROTATE_CHARS/,
    );
    const s = makeServices({ rotateChars: 0 });
    try {
      const { host } = await roomWithTwo(s);
      s.meter.add(host.participant_id, 10_000_000);
      expect(s.meter.exceeded(host.participant_id)).toBe(false);
      const room = (await s.repo.findRoom('REQ-1'))!;
      const members = await s.repo.listParticipants(room.id);
      const self = members.find((m) => m.id === host.participant_id)!;
      expect((await s.nextActions.forMember(room, self, members, { owedSeqs: [] })).do).not.toBe(
        'rotate',
      );
    } finally {
      await closeServices(s);
    }
  });
});
