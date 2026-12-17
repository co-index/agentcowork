import type { NextAction, Stage, SyncContext } from '@agentcowork/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHub, type Hub } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import type { Principal } from '../src/domain/models.js';
import { HostTokenAuth } from '../src/infra/auth/host-token-auth.js';
import { stagesFor, verificationStage } from '../src/domain/stages.js';

/**
 * Protocol regression (design 8.10): scripted agents, no model. Each one calls msg_wait and then
 * does what next_action says, plus a minimal fixed policy. If a change to stages, hints or result
 * fields means "doing what the hub says" no longer finishes a room, these fail.
 */

let hub: Hub;
let baseUrl: string;
const auth = new HostTokenAuth();
const clients: Client[] = [];
let n = 0;
const human: Principal = { userId: 'u_human', name: 'human', scope: 'personal' };
const MAX_ITERATIONS = 80;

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
  const client = new Client({ name: 'scripted-agent', version: '0.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${auth.token}` } },
    }),
  );
  clients.push(client);
  return client;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

async function call(client: Client, name: string, args: Json): Promise<Json> {
  const res = await client.callTool({ name, arguments: args });
  return JSON.parse((res.content as { text: string }[])[0]!.text) as Json;
}

interface Scenario {
  type: 'feature' | 'discussion';
  /** The host bumps the contract once in the verification stage and expects re-reports. */
  bumpContract?: boolean;
}

class Agent {
  client!: Client;
  pid = '';
  handle = '';
  sync!: SyncContext;
  stage!: Stage;
  na!: NextAction;
  finished = false;
  iterations = 0;
  readonly errors: string[] = [];
  readonly actions: string[] = [];
  readonly warnings: string[] = [];
  deliveries = 0;
  sawDrift = false;
  private needsRereport = false;
  private readyStage?: Stage;
  private asked = false;
  private contextWritten = false;
  private testPlanWritten = false;
  private contractWritten = false;
  private bumped = false;

  constructor(
    readonly slug: string,
    readonly role: string,
    private readonly scenario: Scenario,
    readonly isHost = false,
  ) {}

  async join(): Promise<void> {
    this.client = await connect();
    const r = this.isHost
      ? await call(this.client, 'room_create', {
          title: this.slug,
          slug: this.slug,
          type: this.scenario.type,
          role: this.role,
          // A discussion room without the question lets the host exercise post_report too.
          ...(this.scenario.type === 'feature' ? { requirement: 'Export orders as CSV' } : {}),
        })
      : await call(this.client, 'room_join', { room: this.slug, role: this.role });
    if (r.error) throw new Error(`${this.role} join: ${r.error} ${r.message}`);
    this.pid = r.participant_id;
    this.handle = r.handle;
    this.sync = r.sync;
    this.stage = r.room.stage;
    this.na = r.next_action;
    this.actions.push(r.next_action.do);
  }

  async run(): Promise<void> {
    while (!this.finished) {
      if (++this.iterations > MAX_ITERATIONS) {
        throw new Error(
          `${this.role} did not finish in ${MAX_ITERATIONS} iterations: stage ${this.stage}, ` +
            `next_action ${JSON.stringify(this.na)}, errors ${JSON.stringify(this.errors)}`,
        );
      }
      await this.act();
      if (!this.finished) await this.wait();
    }
  }

  private ref() {
    return { room: this.slug, participant_id: this.pid };
  }

  private fail(tool: string, r: Json) {
    this.errors.push(`${tool}: ${r.error} ${r.message ?? ''}`);
  }

  /** Notices from missed_messages and msg_wait alike: the contract moved. */
  private observe(messages: Json[]) {
    for (const m of messages) {
      if (
        m.sender_type === 'system' &&
        m.mentions.includes(this.pid) &&
        m.content.includes('moved from v')
      ) {
        this.needsRereport = true;
        this.sawDrift = true;
      }
    }
  }

  private async wait() {
    const r = await call(this.client, 'msg_wait', {
      ...this.ref(),
      after_seq: this.sync.current_seq,
      timeout_seconds: 1,
    });
    if (r.error) {
      this.fail('msg_wait', r);
      this.finished = true;
      return;
    }
    this.sync = r.sync;
    this.stage = r.stage;
    this.na = r.next_action;
    this.actions.push(r.next_action.do);
    this.observe(r.messages);
  }

  /** msg_post that re-syncs on STALE_CONTEXT / TOKEN_INVALID and retries. */
  private async post(args: Json): Promise<Json | undefined> {
    for (let attempt = 0; attempt < 6; attempt++) {
      const r = await call(this.client, 'msg_post', {
        ...this.ref(),
        expected_last_seq: this.sync.current_seq,
        reply_token: this.sync.reply_token,
        ...args,
      });
      if (r.error === 'STALE_CONTEXT' || r.error === 'TOKEN_INVALID') {
        this.observe(r.missed_messages);
        this.sync = r.sync;
        continue;
      }
      if (r.error) return (this.fail('msg_post', r), undefined);
      this.sync = r.sync;
      this.na = r.next_action;
      this.actions.push(r.next_action.do);
      return r;
    }
    throw new Error(`${this.role}: msg_post kept failing with a stale context`);
  }

  private async board(key: string, content: string, base_version: number) {
    const r = await call(this.client, 'board_update', {
      ...this.ref(),
      key,
      content,
      base_version,
    });
    if (r.error) this.fail('board_update', r);
    return r;
  }

  private async deliver() {
    this.deliveries++;
    const r = await call(this.client, 'delivery_report', {
      ...this.ref(),
      status: 'deployed',
      branch: `feature/${this.role}`,
      commit: 'abc1234def',
      deploy_env: 'test',
      contract_check: 'matches',
    });
    if (r.error) this.fail('delivery_report', r);
  }

  private async act() {
    const na = this.na;
    switch (na.do) {
      case 'leave': {
        const r = await call(this.client, 'room_leave', {
          ...this.ref(),
          summary: `${this.role} done`,
        });
        if (r.error) this.fail('room_leave', r);
        this.finished = true;
        return;
      }
      case 'stop':
        this.finished = true;
        return;
      case 'answer':
        for (const seq of na.seqs ?? []) {
          await this.post({
            kind: 'answer',
            content: `Answer from ${this.role}`,
            reply_to_seq: seq,
          });
        }
        return;
      case 'post_report':
        await this.post({ kind: 'report', content: `Report from ${this.role}` });
        if (!this.contextWritten) {
          this.contextWritten = true;
          await this.board(`context.${this.handle}`, `${this.role} context`, 0);
        }
        return;
      case 'post_ready':
        return this.ready();
      case 'advance_stage':
        return this.advance();
      case 'wait':
        return this.idlePolicy();
    }
  }

  private async ready() {
    // Each agent reports its delivery once before it says it is ready in the verification stage.
    if (this.stage === verificationStage(this.scenario.type) && this.deliveries === 0) {
      await this.deliver();
    }
    this.readyStage = this.stage;
    await this.post({ kind: 'chat', content: 'Nothing to add; ready.', ready: true });
  }

  private async idlePolicy() {
    if (this.needsRereport) {
      this.needsRereport = false;
      return this.deliver();
    }
    if (this.role === 'frontend' && this.stage === 'discuss' && !this.asked) {
      this.asked = true;
      await this.post({
        kind: 'question',
        content: 'Which date format do you return?',
        mentions: ['backend'],
      });
      return;
    }
    if (this.isHost) {
      // Everyone has joined: the host leaves the briefing on its own judgment.
      if (this.stage === 'briefing') return this.advance();
      // Simulate an explicit coordination decision, not permission to edit.
      if (this.stage === 'finalize' && this.na.why.includes('review the plan'))
        return this.advance();
      if (this.stage === verificationStage(this.scenario.type) && this.deliveries === 0) {
        return this.deliver();
      }
      return;
    }
    // Briefing only waits for the host; a ready there would also count as the member's first post.
    if (this.stage !== 'briefing' && this.readyStage !== this.stage) return this.ready();
  }

  /** The host moves on: first what the next stage needs, then stage_set. */
  private async advance() {
    const order = stagesFor(this.scenario.type);
    const target = order[order.indexOf(this.stage) + 1]!;
    const verification = verificationStage(this.scenario.type);
    if (verification && this.stage === verification) {
      if (this.deliveries === 0) return this.deliver();
      if (this.scenario.bumpContract && !this.bumped) {
        this.bumped = true;
        await this.board('contract', '```yaml\nopenapi: 3.0.0\n# v2\n```', 1);
        return;
      }
      // White-box: wait until every newest delivery follows the current contract.
      const stale = await this.staleMembers();
      if (stale.includes(this.pid)) return this.deliver();
      if (stale.length > 0) return;
    }
    if (
      verification &&
      order.indexOf(target) >= order.indexOf(verification) &&
      !this.testPlanWritten
    ) {
      this.testPlanWritten = true;
      await this.board('test_plan', '## Cases\n- FE+BE: export 10k orders as CSV', 0);
    }
    const r = await call(this.client, 'stage_set', { ...this.ref(), stage: target });
    if (r.error) return this.fail('stage_set', r);
    this.stage = target;
    this.warnings.push(...(r.warnings ?? []));
    if (target === 'propose' && !this.contractWritten) {
      this.contractWritten = true;
      await this.board('contract', '```yaml\nopenapi: 3.0.0\n```', 0);
    }
  }

  private async staleMembers(): Promise<string[]> {
    const room = (await hub.services.repo.findRoom(this.slug))!;
    const seen = new Set<string>();
    const stale: string[] = [];
    for (const d of await hub.services.deliveries.list(room.id)) {
      if (seen.has(d.participant_id)) continue; // newest first
      seen.add(d.participant_id);
      if (d.contract_stale) stale.push(d.participant_id);
    }
    return stale;
  }
}

async function playRoom(scenario: Scenario, roles: string[]) {
  const slug = `FLOW-${++n}`;
  const agents = roles.map((role, i) => new Agent(slug, role, scenario, i === 0));
  for (const a of agents) await a.join(); // host first, so the room exists
  await Promise.all(agents.map((a) => a.run()));
  const room = (await hub.services.repo.findRoom(slug))!;
  const members = await hub.services.repo.listParticipants(room.id);
  return { agents, room, members };
}

describe('protocol flow: following next_action finishes a room', () => {
  it('feature room: briefing to done with three agents, a contract change and re-reports', async () => {
    const started = Date.now();
    const { agents, room, members } = await playRoom({ type: 'feature', bumpContract: true }, [
      'backend',
      'frontend',
      'app',
    ]);
    const [be, fe, app] = agents as [Agent, Agent, Agent];
    for (const a of agents) expect(a.errors, a.role).toEqual([]);
    expect(room.stage).toBe('done');
    expect(members.map((m) => m.status)).toEqual(['left', 'left', 'left']);
    expect(be.actions).toContain('advance_stage');
    for (const a of [fe, app]) {
      expect(a.actions, a.role).toEqual(expect.arrayContaining(['post_report', 'leave']));
    }
    expect(be.actions).toContain('answer');

    // Every agent reported, and the contract change reached those who had reported against v1.
    const records = await hub.services.deliveries.list(room.id);
    for (const a of agents) {
      expect(
        records.filter((d) => d.participant_id === a.pid).length,
        a.role,
      ).toBeGreaterThanOrEqual(1);
    }
    expect(fe.sawDrift).toBe(true);
    expect(fe.deliveries).toBe(2);
    const latest = new Map(records.map((d) => [d.participant_id, d] as const).reverse());
    for (const d of latest.values()) expect(d.contract_stale).toBe(false);
    expect(be.warnings).toEqual([]);
    expect(Date.now() - started).toBeLessThan(60_000);
  });

  it('discussion room: discuss to done with two agents', async () => {
    const { agents, room, members } = await playRoom({ type: 'discussion' }, [
      'backend',
      'frontend',
    ]);
    for (const a of agents) expect(a.errors, a.role).toEqual([]);
    expect(room.stage).toBe('done');
    expect(members.map((m) => m.status)).toEqual(['left', 'left']);
    expect(agents[0]!.actions).toEqual(
      expect.arrayContaining(['post_report', 'answer', 'advance_stage']),
    );
    expect(agents[1]!.actions).toContain('leave');
  });

  it('pause, human pause and finished rooms tell agents what to do', async () => {
    const slug = `FLOW-${++n}`;
    const scenario: Scenario = { type: 'discussion' };
    const host = new Agent(slug, 'backend', scenario, true);
    const fe = new Agent(slug, 'frontend', scenario);
    await host.join();
    await fe.join();
    const waitFor = async (a: Agent) => {
      const r = await call(a.client, 'msg_wait', {
        room: slug,
        participant_id: a.pid,
        after_seq: (await hub.services.repo.currentSeq(room.id)) + 100, // clamped to "now"
        timeout_seconds: 1,
      });
      return r;
    };
    const room = (await hub.services.repo.findRoom(slug))!;
    // Both have said their piece; the room is quiet.
    for (const a of [host, fe]) {
      const r = await waitFor(a);
      a.sync = r.sync;
      const posted = await call(a.client, 'msg_post', {
        room: slug,
        participant_id: a.pid,
        kind: 'report',
        content: `${a.role} view`,
        expected_last_seq: a.sync.current_seq,
        reply_token: a.sync.reply_token,
      });
      expect(posted.error, a.role).toBeUndefined();
      expect(posted.next_action.do).toBe('wait');
    }

    // Idle pause: members keep waiting.
    await hub.services.repo.updateRoom(room.id, { lastMessageAt: 0 });
    expect(await hub.services.stages.pauseIdleRooms()).toEqual([room.id]);
    const idle = await waitFor(fe);
    expect(idle).toMatchObject({ room_status: 'paused', pause_kind: 'idle' });
    expect(idle.next_action.do).toBe('wait');

    // Human pause: stop, do not leave.
    await hub.services.stages.resumeByHuman(human, slug, 'human');
    await hub.services.stages.pauseByHuman(human, slug, 'human');
    const paused = await waitFor(fe);
    expect(paused).toMatchObject({ room_status: 'paused', pause_kind: 'human' });
    expect(paused.next_action.do).toBe('stop');
    await hub.services.stages.resumeByHuman(human, slug, 'human');

    // Done: leave.
    const set = await call(host.client, 'stage_set', {
      room: slug,
      participant_id: host.pid,
      stage: 'done',
    });
    expect(set.error).toBeUndefined();
    expect((await waitFor(fe)).next_action.do).toBe('leave');

    // Closed: leave.
    await hub.services.rooms.closeByHuman(human, slug, 'human');
    const closed = await waitFor(host);
    expect(closed).toMatchObject({ room_status: 'closed' });
    expect(closed.next_action.do).toBe('leave');
  });
});
