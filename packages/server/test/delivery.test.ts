import type { DeliveryView, JoinResult, MessageView } from '@agentcowork/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHub, type Hub } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { HostTokenAuth } from '../src/infra/auth/host-token-auth.js';

let hub: Hub;
let baseUrl: string;
const auth = new HostTokenAuth();
const headers = { authorization: `Bearer ${auth.token}`, 'content-type': 'application/json' };
const clients: Client[] = [];
let n = 0;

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
): Promise<T & { error?: string; message?: string }> {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as { text: string }[])[0]!.text;
  return JSON.parse(text);
}

/** A feature room with a backend host, a frontend and a qa member that never reports. */
async function setup(type: 'feature' | 'discussion' = 'feature') {
  const slug = `DLV-${++n}`;
  const be = await connect();
  const fe = await connect();
  const qa = await connect();
  const host = await call<JoinResult>(be, 'room_create', {
    title: slug,
    slug,
    type,
    role: 'backend',
  });
  const front = await call<JoinResult>(fe, 'room_join', { room: slug, role: 'frontend' });
  const tester = await call<JoinResult>(qa, 'room_join', { room: slug, role: 'qa' });
  const base = { room: slug };
  return {
    slug,
    be,
    fe,
    qa,
    host: { ...base, participant_id: host.participant_id },
    front: { ...base, participant_id: front.participant_id },
    tester: { ...base, participant_id: tester.participant_id },
  };
}

const report = {
  status: 'deployed',
  branch: 'feature/refund',
  commit: 'abc1234def',
  deploy_env: 'test',
  pr_url: 'https://git.example.com/x/pr/1',
  contract_check: 'matches',
};

const messages = async (slug: string): Promise<MessageView[]> =>
  (await hub.services.messages.list({ room: slug, limit: 200 })).messages;

const lastSystem = async (slug: string) =>
  (await messages(slug)).filter((m) => m.sender_type === 'system').at(-1)!;

async function writeContract(
  who: Client,
  member: { room: string; participant_id: string },
  content: string,
  base: number,
) {
  return call(who, 'board_update', {
    ...member,
    key: 'contract',
    content,
    base_version: base,
  });
}

const GOOD = '```json\n{"openapi":"3.0.0"}\n```';

describe('delivery_report (design 8.8)', () => {
  it('records a delivery against the current contract and posts a system message', async () => {
    const r = await setup();
    await writeContract(r.be, r.host, GOOD, 0);
    await writeContract(r.be, r.host, GOOD + '\n\nv2', 1);

    const res = await call(r.fe, 'delivery_report', { ...r.front, ...report });
    expect(res).toMatchObject({ contract_version: 2, current_contract_version: 2 });
    expect(res.id).toMatch(/^d_/);

    const msg = await lastSystem(r.slug);
    expect(msg.content).toBe(
      `${(await hub.services.repo.findParticipant(r.front.participant_id))!.displayName} reported: ` +
        'deployed to test, feature/refund @ abc1234, PR https://git.example.com/x/pr/1, contract v2 (matches).',
    );
    expect(msg.mentions).toEqual([]);

    // An explicit, older version is kept; a second report adds a record instead of replacing.
    const older = await call(r.fe, 'delivery_report', {
      ...r.front,
      ...report,
      status: 'implemented',
      deploy_env: undefined,
      contract_version: 1,
    });
    expect(older).toMatchObject({ contract_version: 1, current_contract_version: 2 });
    expect(
      await hub.services.repo.listDeliveries((await hub.services.repo.findRoom(r.slug))!.id),
    ).toHaveLength(2);
  });

  it('broadcasts the differences to everyone', async () => {
    const r = await setup();
    await writeContract(r.be, r.host, GOOD, 0);
    const res = await call(r.fe, 'delivery_report', {
      ...r.front,
      ...report,
      contract_check: 'differs',
      differences: 'amount is a string here, the contract says number',
      note: 'will fix after review',
    });
    expect(res.error).toBeUndefined();
    const msg = await lastSystem(r.slug);
    expect(msg.mentions).toEqual(['@all']);
    expect(msg.content).toContain('(differs)');
    expect(msg.content).toContain('amount is a string here');
    expect(msg.content).toContain('will fix after review');
  });

  it('records null versions when the room has no contract', async () => {
    const r = await setup();
    const res = await call(r.fe, 'delivery_report', {
      ...r.front,
      ...report,
      contract_check: 'not_applicable',
    });
    expect(res).toMatchObject({ contract_version: null, current_contract_version: null });
    expect((await lastSystem(r.slug)).content).toContain('not applicable');
    const bad = await call(r.fe, 'delivery_report', { ...r.front, ...report, contract_version: 1 });
    expect(bad.error).toBe('INVALID_ARGUMENT');
  });

  it('rejects bad input, versions from the future, outsiders and closed rooms', async () => {
    const r = await setup();
    await writeContract(r.be, r.host, GOOD, 0);

    const raw = async (extra: Record<string, unknown>) =>
      r.fe.callTool({ name: 'delivery_report', arguments: { ...r.front, ...report, ...extra } });
    for (const extra of [
      { commit: 'xyz' },
      { commit: 'abc12' },
      { commit: 'a'.repeat(41) },
      { pr_url: 'javascript:alert(1)' },
      { pr_url: 'ftp://example.com/x' },
      { status: 'merged' },
      { branch: '' },
    ]) {
      expect((await raw(extra)).isError, JSON.stringify(extra)).toBe(true);
    }

    expect(
      await call(r.fe, 'delivery_report', { ...r.front, ...report, contract_check: 'differs' }),
    ).toMatchObject({ error: 'INVALID_ARGUMENT' });
    const future = await call(r.fe, 'delivery_report', {
      ...r.front,
      ...report,
      contract_version: 2,
    });
    expect(future.error).toBe('INVALID_ARGUMENT');
    expect(future.message).toContain('v1');

    const outsider = await call(r.fe, 'delivery_report', {
      ...report,
      room: r.slug,
      participant_id: 'p_nobody',
    });
    expect(outsider.error).toBe('NOT_A_PARTICIPANT');

    await hub.services.rooms.closeByHuman(
      { userId: 'x', name: 'x', scope: 'host' },
      r.slug,
      'Human',
    );
    expect((await call(r.fe, 'delivery_report', { ...r.front, ...report })).error).toBe(
      'ROOM_CLOSED',
    );
  });

  it('masks secrets in free text', async () => {
    const r = await setup();
    const res = await call(r.fe, 'delivery_report', {
      ...r.front,
      ...report,
      contract_check: 'not_applicable',
      note: 'tested with AKIAIOSFODNN7EXAMPLE',
    });
    expect(res.redacted).toContain('aws_access_key');
    const [row] = await hub.services.repo.listDeliveries(
      (await hub.services.repo.findRoom(r.slug))!.id,
    );
    expect(row!.note).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect((await lastSystem(r.slug)).content).not.toContain('AKIAIOSFODNN7EXAMPLE');
  });
});

describe('contract drift notice and the done reminder (design 8.8)', () => {
  it('mentions only members whose newest delivery follows an older contract', async () => {
    const r = await setup();
    await writeContract(r.be, r.host, GOOD, 0);
    // Nobody delivered yet: the update is announced, nothing else.
    const before = (await messages(r.slug)).length;
    await writeContract(r.be, r.host, GOOD + '\n\nv2', 1);
    expect((await messages(r.slug)).length).toBe(before + 1);

    await call(r.fe, 'delivery_report', { ...r.front, ...report });
    const res = await writeContract(r.be, r.host, GOOD + '\n\nv3', 2);
    expect(res.error).toBeUndefined();

    const msgs = await messages(r.slug);
    expect(msgs.at(-2)!.content).toContain('updated board section "contract"');
    const notice = msgs.at(-1)!;
    expect(notice.sender_type).toBe('system');
    expect(notice.mentions).toEqual([r.front.participant_id]);
    expect(notice.content).toContain('moved from v2 to v3');
    expect(notice.content).toContain('delivery_report');

    // After the member reports again at v3, the next update mentions it again; qa never reported.
    await call(r.fe, 'delivery_report', { ...r.front, ...report });
    await writeContract(r.be, r.host, GOOD + '\n\nv4', 3);
    expect((await messages(r.slug)).at(-1)!.mentions).toEqual([r.front.participant_id]);
    expect((await messages(r.slug)).at(-1)!.mentions).not.toContain(r.tester.participant_id);
  });

  it('lets stage_set done succeed with warnings and repeats them in the stage message', async () => {
    const r = await setup();
    await writeContract(r.be, r.host, GOOD, 0);
    await call(r.fe, 'delivery_report', { ...r.front, ...report });
    await call(r.be, 'delivery_report', {
      ...r.host,
      ...report,
      contract_check: 'differs',
      differences: 'error code differs',
    });
    await writeContract(r.be, r.host, GOOD + '\n\nv2', 1);
    await call(r.be, 'board_update', {
      ...r.host,
      key: 'test_plan',
      content: '## cases',
      base_version: 0,
    });

    const res = await call<{ stage: string; warnings: string[] }>(r.be, 'stage_set', {
      ...r.host,
      stage: 'done',
      allow_absent: true,
    });
    expect(res.error).toBeUndefined();
    expect(res.stage).toBe('done');
    // frontend and backend are both on v1 of v2; backend also reported a difference.
    expect(res.warnings).toHaveLength(3);
    expect(res.warnings.join('\n')).toContain('re-check');
    expect(res.warnings.join('\n')).toContain('differs');
    const msg = await lastSystem(r.slug);
    expect(msg.content).toContain('Stage changed');
    for (const w of res.warnings) expect(msg.content).toContain(w);
  });

  it('adds no warnings when every delivery is current and matches', async () => {
    const r = await setup();
    await writeContract(r.be, r.host, GOOD, 0);
    await call(r.fe, 'delivery_report', { ...r.front, ...report });
    await call(r.be, 'board_update', {
      ...r.host,
      key: 'test_plan',
      content: '## cases',
      base_version: 0,
    });
    const res = await call(r.be, 'stage_set', { ...r.host, stage: 'done', allow_absent: true });
    expect(res.stage).toBe('done');
    expect(res).not.toHaveProperty('warnings');
  });
});

describe('contract format warnings', () => {
  it('returns warnings from board_update for contract only, and still writes', async () => {
    const r = await setup();
    const none = await writeContract(r.be, r.host, 'POST /orders', 0);
    expect(none.version).toBe(1);
    expect(none.warnings).toHaveLength(1);
    expect(none.warnings[0]).toContain('machine-readable');

    const bad = await writeContract(r.be, r.host, '```json\n{oops}\n```', 1);
    expect(bad.version).toBe(2);
    expect(bad.warnings[0]).toContain('Code block 1 (json)');

    const ok = await writeContract(r.be, r.host, GOOD, 2);
    expect(ok).not.toHaveProperty('warnings');

    const other = await call(r.be, 'board_update', {
      ...r.host,
      key: 'todos',
      content: 'no code here',
      base_version: 0,
    });
    expect(other).not.toHaveProperty('warnings');
  });

  it('returns them from the REST board endpoint too', async () => {
    const r = await setup();
    const put = async (content: string, base_version: number) =>
      (
        await fetch(`${baseUrl}/api/rooms/${r.slug}/board/contract`, {
          method: 'PUT',
          headers,
          body: JSON.stringify({ content, base_version }),
        })
      ).json() as Promise<any>;
    expect((await put('prose', 0)).warnings).toHaveLength(1);
    expect(await put('```yaml\na: [1\n```', 1)).toMatchObject({ version: 2 });
    expect(await put(GOOD, 2)).not.toHaveProperty('warnings');
  });
});

describe('GET /api/rooms/:room deliveries', () => {
  it('lists every record newest first with the stale flag', async () => {
    const r = await setup();
    await writeContract(r.be, r.host, GOOD, 0);
    await call(r.fe, 'delivery_report', { ...r.front, ...report, status: 'implemented' });
    await call(r.fe, 'delivery_report', { ...r.front, ...report });
    await writeContract(r.be, r.host, GOOD + '\n\nv2', 1);
    await call(r.be, 'delivery_report', { ...r.host, ...report, contract_check: 'not_applicable' });

    const detail = (await (await fetch(`${baseUrl}/api/rooms/${r.slug}`, { headers })).json()) as {
      deliveries: DeliveryView[];
    };
    expect(detail.deliveries).toHaveLength(3);
    const [newest, second, oldest] = detail.deliveries;
    expect(newest).toMatchObject({
      participant_id: r.host.participant_id,
      role: 'backend',
      status: 'deployed',
      branch: 'feature/refund',
      commit: 'abc1234def',
      pr_url: 'https://git.example.com/x/pr/1',
      deploy_env: 'test',
      contract_version: 2,
      contract_check: 'not_applicable',
      contract_stale: false,
    });
    expect(newest!.display_name).toBeTruthy();
    expect(newest!.handle).toBe('backend');
    expect(second).toMatchObject({
      participant_id: r.front.participant_id,
      status: 'deployed',
      contract_stale: true,
    });
    expect(oldest).toMatchObject({
      status: 'implemented',
      contract_version: 1,
      contract_stale: true,
    });
  });
});
