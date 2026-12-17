import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultSkillRoot, loadSkillDistribution } from '../src/skill/distribution.js';
import { registerSkillRoutes } from '../src/transports/http/skill.js';

const have = (cmd: string) => spawnSync('sh', ['-c', `command -v ${cmd}`]).status === 0;
const canRun = have('bash') && have('curl') && !!defaultSkillRoot();

describe.skipIf(!canRun)('skill installer end to end', () => {
  const app = Fastify();
  let hub = '';
  let version = '';
  let installer = '';

  beforeAll(async () => {
    const dist = loadSkillDistribution(defaultSkillRoot()!);
    version = dist.version;
    registerSkillRoutes(app, dist);
    hub = await app.listen({ port: 0, host: '127.0.0.1' });
    const scratch = mkdtempSync(join(tmpdir(), 'acw-installer-'));
    installer = join(scratch, 'install.sh');
    const res = await fetch(`${hub}/skill/install.sh`);
    writeFileSync(installer, await res.text());
  });
  afterAll(() => app.close());

  // Async: the hub runs in this process, so a blocking spawn would starve it.
  const sh = async (home: string, args: string[]) => {
    const env = { ...process.env, HOME: home, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' };
    try {
      const out = await promisify(execFile)('bash', args, { env });
      return { status: 0, stdout: out.stdout, stderr: out.stderr };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      return { status: e.code ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
    }
  };

  const cases = [
    {
      client: 'claude',
      skill: '.claude/skills/agentcowork',
      agent: '.claude/agents/agentcowork-member.md',
    },
    {
      client: 'codex',
      skill: '.agents/skills/agentcowork',
      agent: '.codex/agents/agentcowork_member.toml',
    },
    // DeepSeek Harness has no subagent definition files; its generic subagent reads member.md.
    { client: 'dsh', skill: '.dsh/skills/agentcowork', agent: null },
    { client: 'grok', skill: '.grok/skills/agentcowork', agent: null },
    {
      client: 'cursor',
      skill: '.cursor/skills/agentcowork',
      agent: '.cursor/agents/agentcowork-member.md',
    },
    // pi has no subagents at all; it installs apart from Codex's ~/.agents/skills.
    { client: 'pi', skill: '.pi/agent/skills/agentcowork', agent: null },
    // Any other MCP client: the default skill directory, no subagent definition.
    { client: 'generic', skill: '.agents/skills/agentcowork', agent: null },
  ];

  for (const { client, skill, agent } of cases) {
    it(`installs and updates the ${client} skill`, async () => {
      const home = mkdtempSync(join(tmpdir(), 'acw-home-'));
      const run = await sh(home, [installer, client, hub]);
      expect(run.status, run.stderr).toBe(0);
      const dir = join(home, skill);
      for (const f of [
        'SKILL.md',
        'member.md',
        'VERSION',
        'scripts/repo-info.sh',
        'scripts/keep-alive.sh',
        'scripts/update.sh',
      ]) {
        expect(existsSync(join(dir, f)), f).toBe(true);
      }
      if (agent) expect(existsSync(join(home, agent))).toBe(true);
      else if (client === 'dsh') expect(run.stdout).toContain('none needed');
      // pi and generic clients have no subagents: the member runs in the agent's own session.
      else expect(run.stdout).toContain('follows member.md in its own session');
      expect(readFileSync(join(dir, 'VERSION'), 'utf8').trim()).toBe(version);

      const guardian = join(home, '.claude/agents/agentcowork-guardian.md');
      expect(existsSync(guardian)).toBe(client === 'claude');
      if (client === 'claude') {
        const text = readFileSync(guardian, 'utf8');
        expect(text).toContain('## 10. Temporary guardian');
        expect(text).not.toContain('<!-- GUARDIAN_GUIDE -->');
        expect(text).not.toContain('## 7.');
      }
      const update = join(dir, 'scripts', 'update.sh');
      if (client === 'grok') {
        expect(readFileSync(update, 'utf8')).toContain("CLIENT='grok'");
        for (const vendor of ['.cursor', '.agents', '.claude'])
          expect(existsSync(join(home, vendor))).toBe(false);
      }
      expect((await sh(home, [update])).stdout).toContain('up to date');

      writeFileSync(join(dir, 'VERSION'), 'old\n');
      // An older update.sh differs from the one the installer writes; it must survive being
      // replaced while it runs (bash reads a running script from its file as it goes).
      const older = readFileSync(update, 'utf8').replace(/^#.*\n/gm, '');
      writeFileSync(update, older);
      const updated = await sh(home, [update]);
      expect(updated.status, updated.stderr).toBe(0);
      expect(updated.stderr).not.toMatch(/syntax error|unexpected EOF/);
      expect(updated.stdout).toContain('updated');
      expect(readFileSync(join(dir, 'VERSION'), 'utf8').trim()).toBe(version);
    });
  }

  it('installs generic into a custom directory and update.sh remembers client and directory', async () => {
    const home = mkdtempSync(join(tmpdir(), 'acw-home-'));
    const dir = join(home, 'custom', 'skills', 'agentcowork');
    const run = await sh(home, [installer, 'generic', hub, dir]);
    expect(run.status, run.stderr).toBe(0);
    expect(existsSync(join(dir, 'SKILL.md'))).toBe(true);
    expect(existsSync(join(home, '.agents'))).toBe(false);
    const update = join(dir, 'scripts', 'update.sh');
    const script = readFileSync(update, 'utf8');
    expect(script).toContain("CLIENT='generic'");
    expect(script).toContain(`SKILL_ARG='${dir}'`);

    writeFileSync(join(dir, 'VERSION'), 'old\n');
    expect((await sh(home, [update])).stdout).toContain('updated');
    expect(readFileSync(join(dir, 'VERSION'), 'utf8').trim()).toBe(version);
    // The update went back into the same directory, not the default one.
    expect(existsSync(join(home, '.agents'))).toBe(false);
  });

  it('rejects a hub URL that could break out of the generated update.sh', async () => {
    const home = mkdtempSync(join(tmpdir(), 'acw-home-'));
    for (const bad of [
      "http://x.test/'$(touch /tmp/acw-pwned)'",
      'http://x.test/`id`',
      'http://x.test/$HOME',
      'http://x.test/a b',
      'http://x.test/a\\b',
      'http://x.test/"x',
    ]) {
      const run = await sh(home, [installer, 'generic', bad, '~/x/skills/agentcowork']);
      expect(run.status, bad).toBe(2);
      expect(run.stderr).toContain('hub URL');
    }
    expect(existsSync(join(home, 'x'))).toBe(false);
    expect(existsSync('/tmp/acw-pwned')).toBe(false);
  });

  it('expands ~ in the generic directory and rejects relative or quoted ones', async () => {
    const home = mkdtempSync(join(tmpdir(), 'acw-home-'));
    const ok = await sh(home, [installer, 'generic', hub, '~/x/skills/agentcowork']);
    expect(ok.status, ok.stderr).toBe(0);
    expect(existsSync(join(home, 'x/skills/agentcowork/SKILL.md'))).toBe(true);
    expect((await sh(home, [installer, 'generic', hub, 'relative/dir'])).status).toBe(2);
    expect((await sh(home, [installer, 'generic', hub, "/tmp/it's"])).status).toBe(2);
    expect(existsSync(join(home, 'relative'))).toBe(false);
  });
});
