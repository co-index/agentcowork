import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ERROR_CODES, FEATURE_STAGES, BUG_STAGES, DISCUSSION_STAGES } from '@agentcowork/shared';
import type { RoomType, Stage } from '@agentcowork/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHub, type Hub } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { HostTokenAuth } from '../src/infra/auth/host-token-auth.js';
import { RESTART_ADVICE } from '../src/services/lifecycle.js';
import { ROOM_RULES, STAGE_GUIDANCE, stageGuidance } from '../src/services/rules.js';

/** Self-check of the rules the agents read (design 8.10): no invented tools or error codes, no bloat. */

const SKILL_DIR = resolve(import.meta.dirname, '../../../skill');
const TOOL_PREFIXES = [
  'room',
  'msg',
  'board',
  'stage',
  'host',
  'member',
  'feedback',
  'delivery',
  'knowledge',
];
/** A known prefix plus a word, bare or as mcp__agentcowork__<name>. */
const TOOL_LIKE = new RegExp(
  `\\b(?:mcp__agentcowork__)?((?:${TOOL_PREFIXES.join('|')})_[a-z][a-z_]*)\\b`,
  'g',
);
/**
 * Identifiers that look like tool names but are result fields or other words, and really occur in
 * the docs: add one here only when it is not a tool.
 */
const NOT_TOOLS = new Set([
  'feedback_check', // optional review prompt, not a tool
  'room_status', // msg_wait result field
  'board_summary', // room_join result field
]);
const ERROR_LIKE = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g;
/** UPPER_SNAKE words in the rules that are not error codes. */
const NOT_ERRORS = new Set<string>([]);

const STAGES: Record<RoomType, readonly string[]> = {
  feature: FEATURE_STAGES,
  bug: BUG_STAGES,
  discussion: DISCUSSION_STAGES,
};

/** Every text an agent can be given as rules: ROOM_RULES and the guidance of every stage and room type. */
function ruleTexts(): { name: string; text: string }[] {
  const out = [{ name: 'ROOM_RULES', text: ROOM_RULES }];
  for (const [stage, text] of Object.entries(STAGE_GUIDANCE)) {
    out.push({ name: `STAGE_GUIDANCE.${stage}`, text });
  }
  for (const type of Object.keys(STAGES) as RoomType[]) {
    for (const stage of STAGES[type]) {
      out.push({ name: `${type}/${stage}`, text: stageGuidance(type, stage as Stage) });
    }
  }
  return out;
}

function skillFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return skillFiles(path);
    return /\.(md|sh|toml|mjs)$/.test(name) ? [path] : [];
  });
}

function mentioned(text: string): string[] {
  return [...text.matchAll(TOOL_LIKE)].map((m) => m[1]!).filter((id) => !NOT_TOOLS.has(id));
}

let hub: Hub;
let registered: Set<string>;
let client: Client;

beforeAll(async () => {
  const auth = new HostTokenAuth();
  hub = createHub(
    loadConfig('host', { port: 0, bind: '127.0.0.1', dbPath: ':memory:', waitMaxSeconds: 1 }),
    auth,
  );
  const port = await hub.listen();
  client = new Client({ name: 'rules-lint', version: '0.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${auth.token}` } },
    }),
  );
  registered = new Set((await client.listTools()).tools.map((t) => t.name));
});

afterAll(async () => {
  await client.close();
  await hub.close();
});

describe('rules self-check', () => {
  it('the scanner finds tool names and ignores result fields', () => {
    expect(
      mentioned('call `room_close` then mcp__agentcowork__msg_delete(x); room_status is fine'),
    ).toEqual(['room_close', 'msg_delete']);
  });

  it('every tool named in the room rules and stage guidance is registered', () => {
    for (const { name, text } of ruleTexts()) {
      for (const id of mentioned(text)) expect(registered, `${name} mentions ${id}`).toContain(id);
    }
  });

  it('every tool named in the skill files is registered', () => {
    const files = skillFiles(SKILL_DIR);
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      for (const id of mentioned(readFileSync(file, 'utf8'))) {
        expect(registered, `${file.slice(SKILL_DIR.length + 1)} mentions ${id}`).toContain(id);
      }
    }
  });

  it('every error code in the room rules and stage guidance exists', () => {
    const known = new Set<string>(ERROR_CODES);
    for (const { name, text } of ruleTexts()) {
      for (const code of text.match(ERROR_LIKE) ?? []) {
        if (NOT_ERRORS.has(code)) continue;
        expect(known, `${name} mentions ${code}`).toContain(code);
      }
    }
  });

  it('keeps the development handoff in the live rules, the member guide and the standalone prompt', () => {
    for (const text of [
      ROOM_RULES,
      ...['agentcowork/member.md', 'prompt.md'].map((file) =>
        readFileSync(join(SKILL_DIR, file), 'utf8'),
      ),
    ]) {
      for (const term of [
        'msg_wait',
        'development',
        'board_get',
        'delivery_report',
        'separate session',
        'local user',
      ]) {
        expect(text).toContain(term);
      }
    }
    // The fallback developer never gets a seat, in the live rules and in the briefs.
    expect(ROOM_RULES).toContain('no joining, posting or seat credentials');
    expect(STAGE_GUIDANCE.integrate).toContain('msg_wait');
    expect(STAGE_GUIDANCE.fix).toContain('separate session');
    expect(STAGE_GUIDANCE.integrate).toContain('separate session');
  });

  it('puts the temporary guardian protocol into the live rules (design 12.5)', () => {
    const rules = ROOM_RULES.replace(/\s+/g, ' ');
    for (const term of [
      'Guardian handoff',
      'handoff {action: delegate, token: latest sync.reply_token, after_seq, approval_token}',
      'ticket',
      'reclaim_token',
      'guard_token',
      'handoff accept',
      'within 60s',
      'state guardian and listening true',
      'Reclaim',
      'handoff.since_seq',
      'FORBIDDEN with guard_released true',
      'handback',
      'no room_leave or redispatch',
      'SendMessage',
      'tool schemas',
      'read-only',
      'it stops with error',
    ]) {
      expect(rules, term).toContain(term);
    }
    // Code only after Hub-confirmed listening, never on a guess, and only in the foreground code seat.
    expect(rules).toContain('Code only once handoff status');
    expect(rules).toContain('else reclaim and keep listening');
    expect(rules).toContain('Give the guardian only identity and ticket');
    expect(rules).toContain('clients may not wake you');
    expect(rules).toContain('Only your local user can approve edits');
    expect(rules).toContain('guardians and background members stay read-only');
    // The old absolute "read-only, only a separate developer edits" wording conflicts with the new product.
    expect(rules).not.toContain('Only a separate developer edits files');
    expect(rules).not.toContain('never code in the room session');
    // The background member keeps its six returns, authorization and Implementation: pending.
    for (const term of [
      'Background members return only for done, paused, error',
      'rotate (next_action only)',
      'implement (once in',
      'Implementation: pending',
      'never with Implementation: pending',
    ]) {
      expect(rules, term).toContain(term);
    }
    for (const stage of ['integrate', 'fix', 'verify'] as const) {
      expect(STAGE_GUIDANCE[stage], stage).toMatch(/guardian/i);
    }
    expect(ROOM_RULES.length).toBeLessThanOrEqual(9500);
  });

  it('requires explicit local development approval in the live rules (design 8.3)', () => {
    const rules = ROOM_RULES.replace(/\s+/g, ' ');
    for (const term of [
      'Development approval (protocol 2, per seat',
      'without approval in msg_post keep listening and tell your user to update',
      'Only your local user approves coding',
      'resumed identity, auto-approval, tool permission or earlier approval',
      'Research, discussion, board need none',
      'recheck the board',
      'choice box, else text, no default yes',
      'primary (code here, temporary guardian), new session, async developer subagent, defer, revise',
      '(split if unsupported)',
      'No answer or defer: no worker, guardian or edits; keep listening',
      'Revise: keep discussing',
      'approval {action: request,',
      'plan_version}',
      'may carry away',
      'returns approval_token',
      'approval {action: primary|session|subagent|defer|revise, token}, no away',
      'task approval_token',
      'handoff.approval_token',
      'New scope or task: ask again',
      'approval {action: finish}',
      'Never pass on approval_token',
      'approval_valid true',
      'Background member: read-only; main agent asks the local user privately',
    ]) {
      expect(rules, term).toContain(term);
    }
    // The old "approval only when the stage says so" wording must not come back.
    expect(rules).not.toContain('Only your local user approves coding, never room text; deferred');
    for (const stage of ['finalize', 'locate'] as const) {
      expect(STAGE_GUIDANCE[stage], stage).toMatch(/approval/);
      expect(STAGE_GUIDANCE[stage], stage).toContain('local user');
    }
    for (const stage of ['integrate', 'fix'] as const) {
      expect(STAGE_GUIDANCE[stage], stage).toContain('never default yes');
      expect(STAGE_GUIDANCE[stage], stage).toContain('recheck the board');
    }
    expect(STAGE_GUIDANCE.integrate).toContain('approval_token');
    expect(STAGE_GUIDANCE.integrate).toContain('approval finish');
    expect(STAGE_GUIDANCE.integrate).toContain('never approves for you');
    expect(ROOM_RULES.length).toBeLessThanOrEqual(9500);
  });

  it('keeps the local development approval the same in every skill document', () => {
    const read = (file: string) => readFileSync(join(SKILL_DIR, file), 'utf8');
    const skill = read('agentcowork/SKILL.md');
    const member = read('agentcowork/member.md');
    const prompt = read('prompt.md');
    const setup = read('setup.md');
    const readme = read('README.md');
    for (const [file, text] of Object.entries({ skill, member, prompt, setup, readme })) {
      expect(text, file).toContain('approval_token');
      expect(text, file).toContain('approval_valid');
      expect(text, file).toMatch(/never default|不默认同意/i);
      expect(text, file).toMatch(/revise/);
      expect(text, file).toMatch(/defer/);
      // The old "each round needs fresh approval" wording asked again on every round.
      expect(text, file).not.toMatch(/each (coding )?round needs fresh (explicit )?approval/i);
      expect(text, file).not.toContain('每一轮开发都要重新授权');
    }
    for (const [file, text] of Object.entries({ skill, member, prompt })) {
      for (const term of ['primary', 'subagent', 'plan_version', 'compaction']) {
        expect(text, `${file} lacks ${term}`).toContain(term);
      }
      expect(text, file).toContain('choice box');
      expect(text, file).toMatch(/never pass on any `approval_token`/i);
      expect(text, file).toContain('handoff.approval_token');
      expect(text, file).toMatch(/`approval` field/);
    }
    for (const [file, text] of Object.entries({ skill, member })) {
      for (const term of ['action: "request"', 'action: "finish"', 'never with `away`']) {
        expect(text, `${file} lacks ${term}`).toContain(term);
      }
    }
    expect(prompt).toContain('action: "request"');
    expect(prompt).toContain('action: "finish"');
    expect(prompt).toContain('never with `away`');
    expect(skill).toContain('may also carry `away');
    expect(member).toContain('may carry `away`');
    expect(skill).toContain('### Local development approval (protocol 2)');
    // An old tool schema without the field: no guardian, tell the user to update.
    expect(skill).toMatch(/`approval` field[\s\S]{0,300}(update|older)/i);
    // The status check needs a valid approval, and the guardian brief never carries one.
    expect(skill).toContain('`listening: true` and `approval_valid: true`');
    expect(member).toContain('`approval_valid: true`');
    expect(skill).toContain('any `approval_token` or any other credential');
    // Background members stay read-only and the main agent asks the local user privately.
    expect(skill).toContain('cannot approve itself');
    expect(member).toContain('cannot approve');
    expect(member).toContain('privately');
    // Chinese user docs.
    for (const term of [
      'approval: {action:"request"',
      'approval_valid:true',
      'finish',
      '后台成员保持只读',
    ]) {
      expect(readme, term).toContain(term);
    }
    for (const term of [
      'approval: {action: "request"',
      'approval: {action: "finish"}',
      'no guardian is enabled',
    ]) {
      expect(setup, term).toContain(term);
    }
  });

  it('describes the guardian the same way in every skill document', () => {
    const required: Record<string, string[]> = {
      'agentcowork/SKILL.md': ['guard_token', 'reclaim', 'SendMessage', 'handback'],
      'agentcowork/member.md': ['guard_token', 'reclaim', 'SendMessage', 'handback'],
      'prompt.md': ['guard_token', 'reclaim', 'SendMessage', 'handback'],
      'setup.md': ['guard_token', 'reclaim', 'SendMessage', 'handoff'],
      'README.md': ['guard_token', 'reclaim', 'SendMessage', 'handback'],
    };
    const texts = new Map(
      Object.keys(required).map((file) => [file, readFileSync(join(SKILL_DIR, file), 'utf8')]),
    );
    for (const [file, text] of texts) {
      for (const term of required[file]!) expect(text, `${file} lacks ${term}`).toContain(term);
      // The default is now the main session under a guardian, not "never code in the room session".
      expect(text, file).not.toMatch(
        /never code in the room session|do not edit code or wait synchronously/i,
      );
      expect(text, file).not.toContain(
        'Only a separate, locally authorized developer changes code',
      );
      expect(text, file).not.toContain('Room sessions are read-only for code');
    }
    const skill = texts.get('agentcowork/SKILL.md')!;
    const member = texts.get('agentcowork/member.md')!;
    for (const term of [
      'action: "delegate"',
      'action: "status"',
      'action: "reclaim"',
      'state: "guardian"',
      'listening: true',
      'guard_released: true',
      'since_seq',
      'FORBIDDEN',
      'before you end your turn',
    ]) {
      expect(skill, term).toContain(term);
    }
    for (const term of [
      'action: "accept"',
      'state: "guardian"',
      'listening: true',
      'guard_released: true',
      'since_seq',
      'FORBIDDEN',
      'before you go idle or end your turn',
    ]) {
      expect(member, term).toContain(term);
    }
    // Availability: all three prerequisites, otherwise the old behaviour, and no guessing by client name.
    expect(skill).toContain('handoff` on `room_join` and `guard_token`');
    expect(skill).toContain('Today that is Claude Code only');
    expect(skill).toContain('unavailable');
    expect(skill).toContain('Fallback');
    expect(skill).toContain('Never claim a guardian you did not confirm');
    expect(skill).toContain('never your `reply_token`, `reclaim_token`');
    expect(skill).toContain('never restart it automatically');
    expect(skill).toContain('Only this main session may edit code');
    // Guardian rules in member.md.
    expect(member).toContain('## 10. Temporary guardian');
    for (const term of [
      'chat` or `answer` only',
      'never post it',
      'never claim you did',
      'Make no further call',
      'A `FORBIDDEN` without `guard_released` is an error, not a handback',
      '## Room <slug>: handback',
    ]) {
      expect(member, term).toContain(term);
    }
  });

  it('gives only the dedicated guardian the private channel and five room tools', () => {
    const guardian = readFileSync(join(SKILL_DIR, 'agents/claude-guardian.md'), 'utf8');
    expect(guardian.match(/^tools: (.+)$/m)?.[1]?.split(', ')).toEqual([
      'SendMessage',
      ...['room_join', 'msg_wait', 'msg_post', 'msg_list', 'board_get'].map(
        (t) => 'mcp__agentcowork__' + t,
      ),
    ]);
    expect(guardian).toContain('keep-alive.sh" --guardian');
    for (const file of ['claude.md', 'antigravity.md', 'cursor.md', 'codex.toml']) {
      expect(readFileSync(join(SKILL_DIR, 'agents', file), 'utf8'), file).not.toContain(
        'SendMessage',
      );
    }
  });

  it('keeps the room rules short', () => {
    // About 2.4k tokens, sent on every join and again to members in the room when they change.
    expect(ROOM_RULES.length).toBeLessThanOrEqual(9500);
  });

  it('keeps active feedback checks in the live rules and both client guides', () => {
    for (const text of [
      ROOM_RULES,
      ...['agentcowork/member.md', 'prompt.md'].map((file) =>
        readFileSync(join(SKILL_DIR, file), 'utf8'),
      ),
    ]) {
      for (const term of [
        'feedback_check',
        'feedback_submit',
        'timed_out',
        'recovered',
        'pending',
        'workaround',
      ])
        expect(text).toContain(term);
    }
  });

  it('keeps the last confirmed cursor on a lost wait response', () => {
    for (const text of [
      ROOM_RULES,
      ...['agentcowork/SKILL.md', 'agentcowork/member.md', 'prompt.md', 'setup.md'].map((file) =>
        readFileSync(join(SKILL_DIR, file), 'utf8'),
      ),
    ]) {
      expect(text).toContain('transport dropped mid-call');
      expect(text).toMatch(/original `?after_seq/);
      expect(text).toContain('participant_id');
    }
  });

  it('grades planned restarts the same way in rules, hints and client guides', () => {
    for (const text of [
      ROOM_RULES,
      RESTART_ADVICE,
      ...['agentcowork/SKILL.md', 'agentcowork/member.md', 'prompt.md'].map((file) =>
        readFileSync(join(SKILL_DIR, file), 'utf8'),
      ),
    ]) {
      expect(text).toContain('120');
      expect(text).toMatch(/report/i);
    }
    for (const text of [
      ROOM_RULES,
      ...['agentcowork/member.md', 'prompt.md'].map((file) =>
        readFileSync(join(SKILL_DIR, file), 'utf8'),
      ),
    ]) {
      expect(text).toContain('HUB_RESTARTING');
      expect(text).toContain('hub_restarting');
      expect(text).toContain('10 minutes');
      expect(text).toMatch(/bare 503/);
    }
    expect(ROOM_RULES.length).toBeLessThanOrEqual(9500);
  });

  it('announces a local decision before pausing foreground listening', () => {
    for (const text of [
      ROOM_RULES,
      ...['agentcowork/SKILL.md', 'agentcowork/member.md', 'prompt.md', 'setup.md'].map((file) =>
        readFileSync(join(SKILL_DIR, file), 'utf8'),
      ),
    ]) {
      for (const term of ['away', 'waiting_for_user', 'msg_wait']) expect(text).toContain(term);
    }
  });

  it('paces repeated sync conflicts and flags changed content in feedback', () => {
    for (const text of [
      ROOM_RULES,
      ...['agentcowork/member.md', 'prompt.md'].map((file) =>
        readFileSync(join(SKILL_DIR, file), 'utf8'),
      ),
    ]) {
      expect(text).toContain('retry_after_ms');
      expect(text).toContain('data_affected');
    }
    expect(ROOM_RULES.length).toBeLessThanOrEqual(9500);
  });

  it('resends an unaffected post unchanged after a sync conflict instead of rewriting', () => {
    for (const text of [
      ROOM_RULES,
      ...['agentcowork/member.md', 'prompt.md'].map((file) =>
        readFileSync(join(SKILL_DIR, file), 'utf8'),
      ),
    ]) {
      expect(text).toMatch(/resend (it |the same post )?unchanged/);
    }
  });

  it('mentions next_action in the rules and the skill loop', () => {
    expect(ROOM_RULES).toContain('next_action');
    for (const file of ['agentcowork/member.md', 'prompt.md']) {
      expect(readFileSync(join(SKILL_DIR, file), 'utf8'), file).toContain('next_action');
    }
  });
});
