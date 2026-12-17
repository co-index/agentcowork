import type { JoinResult, RepoProfileView, SearchResult } from '@agentcowork/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHub, createServices, type Hub, type Services } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { HostTokenAuth } from '../src/infra/auth/host-token-auth.js';
import { excerptAround } from '../src/services/knowledge-service.js';
import { alice, bob, carol, closeServices, expectAppError } from './helpers.js';

/** Services with a clock the test moves by hand, so "newest first" is exact. */
function withClock() {
  let now = Date.parse('2026-12-01T00:00:00Z');
  const s = createServices(
    { dbPath: ':memory:', waitMaxSeconds: 1, heartbeatSeconds: 0 },
    { now: () => now },
  );
  return { s, tick: (ms = 60_000) => (now += ms) };
}

async function say(s: Services, slug: string, participantId: string, content: string) {
  const room = (await s.repo.findRoom(slug))!;
  await s.thread.append({
    roomId: room.id,
    senderType: 'agent',
    participantId,
    userId: 'u',
    senderName: null,
    senderRole: null,
    kind: 'chat',
    content,
    mentions: [],
    replyToSeq: null,
    evidence: [],
    ready: false,
  });
}

describe('knowledge_search (design 8.9)', () => {
  it('searches board sections and messages of every room, closed ones too, newest first', async () => {
    const { s, tick } = withClock();
    const a = await s.rooms.create(alice, {
      title: 'Old refund',
      type: 'feature',
      slug: 'REQ-OLD',
      requirement: 'Refund amounts are integers in cents',
      role: 'backend',
    });
    tick();
    await say(s, 'REQ-OLD', a.participant_id, 'We agreed the REFUND endpoint is idempotent');
    await s.rooms.closeByHuman(alice, 'REQ-OLD', 'Ann');
    tick();
    const b = await s.rooms.create(bob, {
      title: 'New refund',
      type: 'bug',
      slug: 'BUG-NEW',
      requirement: 'unrelated',
      role: 'frontend',
    });
    tick();
    await say(s, 'BUG-NEW', b.participant_id, 'refund button double submits');

    const hits = (await s.knowledge.search({ query: ' Refund ' })).hits;
    expect(hits.map((h) => [h.room.slug, h.source, h.key ?? h.seq])).toEqual([
      ['BUG-NEW', 'message', 3],
      ['REQ-OLD', 'message', 3],
      // The requirement is both a board section and the room's first message, written together.
      ['REQ-OLD', 'board', 'requirement'],
      ['REQ-OLD', 'message', 2],
    ]);
    expect(hits[1]!.room).toEqual({
      slug: 'REQ-OLD',
      title: 'Old refund',
      type: 'feature',
      stage: 'briefing',
      status: 'closed',
    });
    expect(hits[0]!.excerpt).toBe('refund button double submits');
    expect(hits[0]!.updated_at).toMatch(/^2026-12-01T/);

    // Cut to the limit, newest first.
    expect((await s.knowledge.search({ query: 'refund', limit: 2 })).hits).toHaveLength(2);
    await closeServices(s);
  });

  it('skips system messages, matches Chinese and treats % _ and \\ literally', async () => {
    const { s, tick } = withClock();
    const a = await s.rooms.create(alice, {
      title: 'Literal',
      type: 'discussion',
      slug: 'TALK-1',
      role: 'backend',
    });
    tick();
    await say(s, 'TALK-1', a.participant_id, '金额一律用分，不要用元');
    tick();
    await say(s, 'TALK-1', a.participant_id, 'rate is 100% sure');
    tick();
    await say(s, 'TALK-1', a.participant_id, 'rate is 100 sure');
    tick();
    await say(s, 'TALK-1', a.participant_id, 'snake_case and snakeXcase');
    tick();
    await say(s, 'TALK-1', a.participant_id, 'path C:\\temp\\dir');

    const find = async (query: string) =>
      (await s.knowledge.search({ query })).hits.map((h) => h.excerpt);

    // "created by" / "joined as" only occur in system messages.
    expect(await find('created by')).toEqual([]);
    expect(await find('一律')).toEqual(['金额一律用分，不要用元']);
    expect(await find('100%')).toEqual(['rate is 100% sure']);
    expect(await find('e_c')).toEqual(
      ['snake_case and snakeXcase'].slice(0, 0).concat(['snake_case and snakeXcase']),
    );
    expect(await find('snake_c')).toEqual(['snake_case and snakeXcase']);
    expect(await find('\\temp')).toEqual(['path C:\\temp\\dir']);
    expect(await find('%%')).toEqual([]);
    await closeServices(s);
  });

  it('builds an excerpt around the first match with ellipses where it is cut', () => {
    const text = `${'a'.repeat(200)} NEEDLE ${'b'.repeat(300)}`;
    const excerpt = excerptAround(text, 'needle');
    expect(excerpt.startsWith('…')).toBe(true);
    expect(excerpt.endsWith('…')).toBe(true);
    expect(excerpt).toContain('NEEDLE');
    expect(excerpt.length).toBeLessThanOrEqual(80 + 6 + 120 + 2);
    expect(excerptAround('short NEEDLE text', 'needle')).toBe('short NEEDLE text');
  });

  it('validates arguments', async () => {
    const { s } = withClock();
    await expectAppError(s.knowledge.search({}), 'INVALID_ARGUMENT');
    await expectAppError(s.knowledge.search({ query: ' a ' }), 'INVALID_ARGUMENT');
    await expectAppError(s.knowledge.search({ query: '   ' }), 'INVALID_ARGUMENT');
    // A repo alone is fine and reports "no profile".
    expect(await s.knowledge.search({ repo: 'nowhere' })).toEqual({ hits: [], profile: null });
    await closeServices(s);
  });
});

describe('related rooms and repo profiles (design 8.9)', () => {
  const repo = (name: string) => ({ name });

  it('ranks by shared repositories then recent activity, excludes itself, cuts to five', async () => {
    const { s, tick } = withClock();
    const open = async (
      slug: string,
      repos: string[],
      type: 'feature' | 'discussion' = 'feature',
    ) => {
      const first = await s.rooms.create(alice, {
        title: `Room ${slug}`,
        type,
        slug,
        requirement: type === 'discussion' ? 'the question' : undefined,
        role: 'backend',
        repo: repo(repos[0]!),
      });
      for (const [i, name] of repos.slice(1).entries()) {
        await s.rooms.join(bob, { room: slug, role: `custom:r${i}`, repo: repo(name) });
      }
      tick();
      return first;
    };
    const decide = async (slug: string, who: string, content: string) => {
      const room = (await s.repo.findRoom(slug))!;
      const participant = (await s.repo.findParticipant(who))!;
      await s.board.update({ kind: 'agent', principal: alice, participant }, room.id, {
        key: 'decisions',
        content,
        base_version: 0,
      });
    };

    const one = await open('REQ-ONE', ['mall-web']);
    await decide('REQ-ONE', one.participant_id, 'x'.repeat(400));
    tick();
    await open('REQ-TWO', ['mall-web', 'order-svc']);
    tick();
    await open('REQ-NONE', ['unrelated']);
    const talk = await open('TALK-OLD', ['order-svc'], 'discussion');
    expect(talk.related_rooms?.map((r) => r.slug)).toEqual(['REQ-TWO']);
    // Left members of the old room still count; the left one here does not.
    await s.rooms.leave(alice, { room: 'REQ-ONE', participant_id: one.participant_id });

    const fresh = await s.rooms.create(carol, {
      title: 'Now',
      type: 'feature',
      slug: 'REQ-NOW',
      role: 'backend',
      repo: repo('order-svc'),
    });
    expect(fresh.related_rooms?.map((r) => r.slug)).toEqual(['TALK-OLD', 'REQ-TWO']);
    const joined = await s.rooms.join(bob, {
      room: 'REQ-NOW',
      role: 'frontend',
      repo: repo('mall-web'),
    });
    const related = joined.related_rooms!;
    // REQ-TWO shares both repositories; the others one each, the most recently active first.
    expect(related.map((r) => [r.slug, r.repos])).toEqual([
      ['REQ-TWO', ['mall-web', 'order-svc']],
      ['REQ-ONE', ['mall-web']],
      ['TALK-OLD', ['order-svc']],
    ]);
    expect(related[1]).toMatchObject({ type: 'feature', status: 'open' });
    expect(related[1]!.decisions_excerpt).toBe(`${'x'.repeat(300)}…`);
    expect(related[0]!.decisions_excerpt).toBeUndefined();
    // A discussion room shows its topic when it has no decisions.
    expect(related[2]!.decisions_excerpt).toBe('the question');
    expect(joined.related_rooms_hint).toContain('board_get');
    expect(related.map((r) => r.slug)).not.toContain('REQ-NOW');

    // A member that left no longer counts; a member without a repo adds nothing.
    const gone = await s.rooms.join(carol, {
      room: 'REQ-NOW',
      role: 'qa',
      repo: repo('unrelated'),
    });
    await s.rooms.leave(carol, { room: 'REQ-NOW', participant_id: gone.participant_id });
    const noRepo = await s.rooms.create(carol, {
      title: 'None',
      type: 'bug',
      slug: 'BUG-1',
      role: 'qa',
    });
    expect(noRepo.related_rooms).toBeUndefined();
    expect(noRepo.related_rooms_hint).toBeUndefined();
    expect(noRepo.repo_profiles).toBeUndefined();

    // At most five.
    for (let i = 0; i < 6; i++) await open(`REQ-C${i}`, ['common']);
    const many = await s.rooms.create(carol, {
      title: 'Many',
      type: 'feature',
      slug: 'REQ-MANY',
      role: 'backend',
      repo: repo('common'),
    });
    expect(many.related_rooms).toHaveLength(5);
    expect(many.related_rooms![0]!.slug).toBe('REQ-C5');
    await closeServices(s);
  });

  it('saves repo_profile on room_leave, versions it and hands it to later joiners', async () => {
    const { s } = withClock();
    const a = await s.rooms.create(alice, {
      title: 'First',
      type: 'feature',
      slug: 'REQ-P1',
      role: 'backend',
      repo: repo('order-svc'),
    });
    const left = await s.rooms.leave(alice, {
      room: 'REQ-P1',
      participant_id: a.participant_id,
      summary: 'done',
      repo_profile: 'Owns orders. Amounts in cents. key AKIAABCDEFGHIJKLMNOP',
    });
    expect(left).toEqual({ ok: true, repo_profile_version: 1 });
    const stored = await s.knowledge.getProfile('order-svc');
    expect(stored).toMatchObject({ repo: 'order-svc', version: 1, room: 'REQ-P1' });
    expect(stored.updated_by).toBe(a.members[0]!.display_name);
    expect(stored.content).toContain('Amounts in cents');
    expect(stored.content).toContain('[REDACTED:aws_access_key]');
    expect(stored.content).not.toContain('AKIAABCDEFGHIJKLMNOP');
    const notes = (await s.messages.list({ room: 'REQ-P1', limit: 50 })).messages;
    expect(
      notes.some((m) => m.content.includes('updated the profile of repo order-svc to v1')),
    ).toBe(true);

    const b = await s.rooms.create(bob, {
      title: 'Second',
      type: 'feature',
      slug: 'REQ-P2',
      role: 'backend',
      repo: repo('order-svc'),
    });
    expect(Object.keys(b.repo_profiles!)).toEqual(['order-svc']);
    expect(b.repo_profiles!['order-svc']!.version).toBe(1);
    const again = await s.rooms.leave(bob, {
      room: 'REQ-P2',
      participant_id: b.participant_id,
      repo_profile: 'Owns orders and refunds.',
    });
    expect(again.repo_profile_version).toBe(2);
    expect((await s.knowledge.search({ repo: 'order-svc' })).profile).toMatchObject({
      version: 2,
      content: 'Owns orders and refunds.',
      room: 'REQ-P2',
    });

    // Without a repository there is nothing to attach it to, and the member stays in the room.
    const c = await s.rooms.create(carol, {
      title: 'Third',
      type: 'bug',
      slug: 'BUG-P3',
      role: 'qa',
    });
    await expectAppError(
      s.rooms.leave(carol, { room: 'BUG-P3', participant_id: c.participant_id, repo_profile: 'x' }),
      'INVALID_ARGUMENT',
    );
    expect((await s.repo.findParticipant(c.participant_id))!.status).not.toBe('left');
    await closeServices(s);
  });

  it('lets a human edit profiles with an optimistic lock', async () => {
    const { s } = withClock();
    const v1 = await s.knowledge.putByHuman('mall-web', {
      name: 'Ann',
      content: 'v1',
      base_version: 0,
    });
    expect(v1).toMatchObject({ version: 1, updated_by: 'Ann (human)' });
    await s.knowledge.putByHuman('mall-web', { content: 'v2', base_version: 1 });
    const stale = await expectAppError(
      s.knowledge.putByHuman('mall-web', { content: 'late', base_version: 1 }),
      'VERSION_CONFLICT',
    );
    expect((stale.data.current as RepoProfileView).version).toBe(2);
    const list = await s.knowledge.listProfiles();
    expect(list.repos).toHaveLength(1);
    expect(list.repos[0]).not.toHaveProperty('content');
    await expectAppError(s.knowledge.getProfile('nope'), 'NOT_FOUND');
    await closeServices(s);
  });
});

describe('over MCP and REST', () => {
  let hub: Hub;
  let baseUrl: string;
  const auth = new HostTokenAuth();
  const headers = { authorization: `Bearer ${auth.token}`, 'content-type': 'application/json' };
  const clients: Client[] = [];

  beforeAll(async () => {
    hub = createHub(
      loadConfig('host', {
        port: 0,
        bind: '127.0.0.1',
        dbPath: ':memory:',
        waitMaxSeconds: 2,
        heartbeatSeconds: 0,
      }),
      auth,
    );
    baseUrl = `http://127.0.0.1:${await hub.listen()}`;
  });
  afterAll(async () => {
    await Promise.all(clients.map((c) => c.close()));
    await hub.close();
  });

  async function connect(): Promise<Client> {
    const client = new Client({ name: 'test-agent', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${auth.token}` } },
      }),
    );
    clients.push(client);
    return client;
  }
  async function call<T = Record<string, any>>(
    client: Client,
    name: string,
    args: Record<string, unknown>,
  ) {
    const res = await client.callTool({ name, arguments: args });
    return JSON.parse((res.content as { text: string }[])[0]!.text) as T & {
      error?: string;
      message?: string;
    };
  }
  const rest = (path: string, init: RequestInit = {}) =>
    fetch(`${baseUrl}/api${path}`, { ...init, headers: { ...headers, ...init.headers } });

  it('fences search hits, related rooms and profiles, and reaches other rooms without joining', async () => {
    const old = await connect();
    const first = await call<JoinResult>(old, 'room_create', {
      title: 'Refund history',
      slug: 'REQ-HIST',
      requirement: 'Refund needs a ledger entry per attempt',
      role: 'backend',
      repo: { name: 'ledger-svc' },
    });
    await call(old, 'board_update', {
      room: 'REQ-HIST',
      participant_id: first.participant_id,
      key: 'decisions',
      content: 'Decided: ledger rows are append-only.',
      base_version: 0,
    });
    const left = await call(old, 'room_leave', {
      room: 'REQ-HIST',
      participant_id: first.participant_id,
      summary: 'ok',
      repo_profile: 'Ledger service. Append-only rows.',
    });
    expect(left).toMatchObject({ ok: true, repo_profile_version: 1 });

    const agent = await connect();
    const created = await call<JoinResult & { untrusted_content_notice?: string }>(
      agent,
      'room_create',
      { title: 'Next refund', slug: 'REQ-NEXT', role: 'backend', repo: { name: 'ledger-svc' } },
    );
    expect(created.related_rooms).toHaveLength(1);
    expect(created.related_rooms![0]!.decisions_excerpt).toMatch(
      /^<room-content nonce="[a-z2-7]+" room="REQ-HIST">\nDecided: ledger rows are append-only\.\n<\/room-content nonce="[a-z2-7]+">$/,
    );
    expect(created.repo_profiles!['ledger-svc']!.content).toMatch(
      /^<room-content nonce="[a-z2-7]+" repo_profile="ledger-svc">\nLedger service/,
    );
    expect(created.untrusted_content_notice).toBeDefined();
    expect(created.related_rooms_hint).toContain('board_get');

    // Another room's board is readable without being a member (host mode).
    const board = await call<{ sections: Record<string, { content: string }> }>(
      agent,
      'board_get',
      { room: 'REQ-HIST', keys: ['decisions'] },
    );
    expect(board.sections['decisions']!.content).toContain('append-only');

    const found = await call<SearchResult>(agent, 'knowledge_search', {
      query: 'LEDGER',
      repo: 'ledger-svc',
    });
    expect(found.hits.length).toBeGreaterThanOrEqual(2);
    for (const h of found.hits) {
      expect(h.excerpt).toMatch(/^<room-content nonce="[a-z2-7]+" (board|seq)="[^"]+">\n/);
    }
    expect(found.hits.map((h) => h.room.slug)).toContain('REQ-HIST');
    expect(found.profile!.content).toMatch(/^<room-content nonce="[a-z2-7]+" repo_profile=/);
    expect(found.profile).toMatchObject({ version: 1, room: 'REQ-HIST' });

    const bad = await call(agent, 'knowledge_search', {});
    expect(bad.error).toBe('INVALID_ARGUMENT');
    const none = await call<SearchResult>(agent, 'knowledge_search', { repo: 'unknown' });
    expect(none.profile).toBeNull();
  });

  it('serves search and profiles over REST, unfenced, with a 409 on a stale edit', async () => {
    const res = await rest('/search?q=append-only&limit=5');
    expect(res.status).toBe(200);
    const body = (await res.json()) as SearchResult;
    expect(body.hits[0]!.excerpt).toBe('Decided: ledger rows are append-only.');
    expect((await rest('/search?q=a')).status).toBe(400);
    expect((await rest('/search')).status).toBe(400);

    const list = (await (await rest('/repos')).json()) as { repos: Record<string, unknown>[] };
    expect(list.repos.map((r) => r.repo)).toContain('ledger-svc');
    expect(list.repos[0]).not.toHaveProperty('content');
    const one = (await (await rest('/repos/ledger-svc')).json()) as RepoProfileView;
    expect(one).toMatchObject({ version: 1, content: 'Ledger service. Append-only rows.' });
    expect((await rest('/repos/none')).status).toBe(404);

    const put = (base: number, content: string) =>
      rest(`/repos/${encodeURIComponent('org/new-web')}`, {
        method: 'PUT',
        body: JSON.stringify({ name: 'Ann', content, base_version: base }),
      });
    const created = await put(0, 'first');
    expect(created.status).toBe(200);
    expect(await created.json()).toMatchObject({
      repo: 'org/new-web',
      version: 1,
      updated_by: 'Ann (human)',
    });
    expect((await put(1, 'second')).status).toBe(200);
    const stale = await put(1, 'late');
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({
      error: 'VERSION_CONFLICT',
      current: { version: 2, content: 'second' },
    });
    expect(
      (
        await rest('/repos/x', {
          method: 'PUT',
          body: JSON.stringify({ content: 'y'.repeat(6001), base_version: 0 }),
        })
      ).status,
    ).toBe(400);
  });
});
