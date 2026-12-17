import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultSkillRoot, loadSkillDistribution } from '../src/skill/distribution.js';
import { registerSkillRoutes } from '../src/transports/http/skill.js';

function writeTree(root: string, files: Record<string, string>) {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
}

const TREE: Record<string, string> = {
  'agentcowork/SKILL.md': '# skill\nSkill version: `__SKILL_VERSION__`\n',
  'agentcowork/member.md': '# member $& guide\nversion __SKILL_VERSION__\n',
  'agentcowork/scripts/repo-info.sh': '#!/bin/sh\n',
  'agents/claude.md': '---\nname: claude-agent\n---\n<!-- MEMBER_GUIDE -->\n',
  'agents/cursor.md': '---\nname: cursor-agent\n---\n<!-- MEMBER_GUIDE -->\n',
  'agents/antigravity.md': '---\nname: agy-agent\n---\n<!-- MEMBER_GUIDE -->\n',
  'agents/codex.toml':
    "name = \"codex\"\ndeveloper_instructions = '''\n<!-- MEMBER_GUIDE -->\n'''\n",
  'install.sh': '#!/usr/bin/env bash\necho hi\n',
  'prompt.md': '# prompt\n---\nrules',
  'setup.md':
    'v __SKILL_VERSION__\ncurl -fsSL __HUB__/skill/install.sh | bash -s -- claude __HUB__\n',
};

function tempRoot(overrides: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'acw-skill-'));
  writeTree(root, { ...TREE, ...overrides, 'README.md': 'not served' });
  return root;
}

describe('skill download routes', () => {
  const app = Fastify();
  const root = tempRoot();
  const dist = loadSkillDistribution(root);

  beforeAll(async () => {
    registerSkillRoutes(app, dist);
    await app.ready();
  });
  afterAll(() => app.close());

  const get = (url: string) => app.inject({ method: 'GET', url });

  it('serves setup.md with the address the agent used', async () => {
    const direct = await app.inject({
      method: 'GET',
      url: '/setup.md',
      headers: { host: 'hub.local:8787' },
    });
    expect(direct.body).toBe(
      `v ${dist.version}\ncurl -fsSL http://hub.local:8787/skill/install.sh | bash -s -- claude http://hub.local:8787\n`,
    );
    const proxied = await app.inject({
      method: 'GET',
      url: '/skill/setup.md',
      headers: {
        host: 'pod:8787',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'cowork.example.com',
      },
    });
    expect(proxied.body).toContain('https://cowork.example.com/skill/install.sh');
    // A forged host never reaches the commands.
    const forged = await app.inject({
      method: 'GET',
      url: '/setup.md',
      headers: { host: 'evil.com; rm -rf ~' },
    });
    expect(forged.body).not.toContain('evil');
  });

  it('serves the version as JSON', async () => {
    const res = await get('/skill/version');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ version: dist.version });
    expect(dist.version).toMatch(/^[0-9a-f]{12}$/);
    expect(res.headers['cache-control']).toBe('no-cache');
  });

  it('stamps the version into SKILL.md and member.md', async () => {
    const skill = await get('/skill/agentcowork/SKILL.md');
    expect(skill.body).toBe(`# skill\nSkill version: \`${dist.version}\`\n`);
    expect(skill.headers['content-type']).toContain('text/markdown');
    const member = await get('/skill/agentcowork/member.md');
    expect(member.body).toContain(`version ${dist.version}`);
    expect(member.body).not.toContain('__SKILL_VERSION__');
  });

  it('serves the installer, helper script and prompt as they are', async () => {
    const install = await get('/skill/install.sh');
    expect(install.headers['content-type']).toContain('text/x-shellscript');
    expect(install.body).toContain('echo hi');
    expect((await get('/skill/agentcowork/scripts/repo-info.sh')).statusCode).toBe(200);
    expect((await get('/skill/prompt.md')).body).toContain('rules');
  });

  it('builds every client definition from its template and the member guide', async () => {
    for (const [client, name] of [
      ['claude', 'claude-agent'],
      ['cursor', 'cursor-agent'],
      ['antigravity', 'agy-agent'],
      ['codex', 'codex'],
    ] as const) {
      const res = await get(`/skill/agents/${client}`);
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain(name);
      expect(res.body).toContain(`# member $& guide\nversion ${dist.version}`);
      expect(res.body).not.toContain('MEMBER_GUIDE');
      expect(res.body).not.toContain('__SKILL_VERSION__');
    }
    const codex = (await get('/skill/agents/codex')).body;
    expect(codex).toMatch(/developer_instructions = '''\n# member[\s\S]*\n'''\n$/);
    expect((await get('/skill/agents/codex')).headers['content-type']).toContain('toml');
    expect((await get('/skill/agents/claude')).headers['content-type']).toContain('text/markdown');
  });

  it('404s on unknown clients, other files and traversal', async () => {
    for (const url of [
      '/skill/agents/gemini',
      '/skill/agents/claude.md',
      '/skill/README.md',
      '/skill/../package.json',
      '/skill/agentcowork/',
    ]) {
      expect((await get(url)).statusCode).toBe(404);
    }
  });
});

describe('skill distribution loader', () => {
  it('changes the version when any source file changes', () => {
    const a = loadSkillDistribution(tempRoot());
    const same = loadSkillDistribution(tempRoot());
    const b = loadSkillDistribution(
      tempRoot({ 'install.sh': '#!/usr/bin/env bash\necho changed\n' }),
    );
    expect(same.version).toBe(a.version);
    expect(b.version).not.toBe(a.version);
  });

  it('tolerates a partial root', () => {
    const root = mkdtempSync(join(tmpdir(), 'acw-skill-'));
    writeTree(root, { 'agentcowork/SKILL.md': '# only skill' });
    const dist = loadSkillDistribution(root);
    expect(dist.version).toMatch(/^[0-9a-f]{12}$/);
    expect([...dist.assets.keys()]).toEqual(['agentcowork/SKILL.md']);
  });

  it('refuses a member guide that would break the TOML literal string', () => {
    const root = tempRoot({ 'agentcowork/member.md': "bad ''' guide" });
    expect(() => loadSkillDistribution(root)).toThrow(/member\.md.*'''/);
  });

  it('loads the shipped skill files', () => {
    const root = defaultSkillRoot();
    expect(root).toMatch(/skill$/);
    const dist = loadSkillDistribution(root!);
    for (const path of [
      'agentcowork/SKILL.md',
      'agentcowork/member.md',
      'agentcowork/scripts/repo-info.sh',
      'agentcowork/scripts/keep-alive.sh',
      'install.sh',
      'prompt.md',
      'setup.md',
      'agents/claude',
      'agents/claude-guardian',
      'agents/cursor',
      'agents/antigravity',
      'agents/codex',
    ]) {
      expect(dist.assets.has(path), path).toBe(true);
    }
    for (const [path, asset] of dist.assets) {
      if (path.startsWith('agents/') || path.endsWith('.md')) {
        expect(asset.body, path).not.toContain('__SKILL_VERSION__');
        expect(asset.body, path).not.toContain('MEMBER_GUIDE');
      }
    }
    // The Claude Code member carries the keep-alive stop hook.
    expect(dist.assets.get('agents/claude')!.body).toMatch(/\n  Stop:[\s\S]*keep-alive\.sh/);
    // …and updates the installed skill before it joins a room (design 12.3).
    expect(dist.assets.get('agents/claude')!.body).toMatch(
      /\n  PreToolUse:\n    - matcher: 'mcp__agentcowork__room_join\|mcp__agentcowork__room_create'[\s\S]*scripts\/update\.sh/,
    );
    const skill = dist.assets.get('agentcowork/SKILL.md')!.body;
    expect(skill).toContain(`Skill version: \`${dist.version}\``);
    expect(readFileSync(join(root!, 'install.sh'), 'utf8')).toBe(
      dist.assets.get('install.sh')!.body,
    );
  });
});
