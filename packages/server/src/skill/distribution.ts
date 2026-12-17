import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Source files that make up the distributed skill; missing ones are skipped. */
const SOURCE_FILES = [
  'agentcowork/SKILL.md',
  'agentcowork/member.md',
  'agentcowork/scripts/repo-info.sh',
  'agentcowork/scripts/keep-alive.sh',
  'agents/claude.md',
  'agents/claude-guardian.md',
  'agents/cursor.md',
  'agents/antigravity.md',
  'agents/codex.toml',
  'install.sh',
  'prompt.md',
  'setup.md',
] as const;

const VERSION_PLACEHOLDER = '__SKILL_VERSION__';
/** Replaced per request in setup.md with the hub's public address. */
export const HUB_PLACEHOLDER = '__HUB__';
const GUIDE_LINE = /^<!-- MEMBER_GUIDE -->[ \t]*$/m;

export const AGENT_CLIENTS = ['claude', 'cursor', 'antigravity', 'codex'] as const;

export interface SkillAsset {
  body: string;
  contentType: string;
}

export interface SkillDistribution {
  /** First 12 hex chars of a hash over all source files. */
  version: string;
  /** Public assets keyed by their path below `/skill/`. */
  assets: ReadonlyMap<string, SkillAsset>;
}

/**
 * In the monorepo the skill is `<repo>/skill`; the published package ships a copy in `skill/`.
 * The repo copy comes first: `packages/server/skill` is a git-ignored build artifact that goes stale.
 */
export function defaultSkillRoot(): string | undefined {
  // src/skill/ and dist/skill/ are both 2 levels below the package root.
  const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  return [join(pkgRoot, '..', '..', 'skill'), join(pkgRoot, 'skill')].find((dir) =>
    existsSync(join(dir, 'agentcowork', 'SKILL.md')),
  );
}

const MARKDOWN = 'text/markdown; charset=utf-8';
const SHELL = 'text/x-shellscript; charset=utf-8';

/** Reads the skill sources once; the result is immutable and cheap to serve. */
export function loadSkillDistribution(root: string): SkillDistribution {
  const raw = new Map<string, Buffer>();
  for (const file of SOURCE_FILES) {
    const path = join(root, file);
    if (existsSync(path)) raw.set(file, readFileSync(path));
  }

  const hash = createHash('sha256');
  for (const file of [...raw.keys()].sort()) {
    hash.update(file).update('\0').update(raw.get(file)!);
  }
  const version = hash.digest('hex').slice(0, 12);

  const text = (file: string) => raw.get(file)?.toString('utf8');
  const stamp = (value: string) => value.split(VERSION_PLACEHOLDER).join(version);
  const assets = new Map<string, SkillAsset>();

  const skill = text('agentcowork/SKILL.md');
  if (skill !== undefined) {
    assets.set('agentcowork/SKILL.md', { body: stamp(skill), contentType: MARKDOWN });
  }
  const guide = text('agentcowork/member.md');
  if (guide !== undefined) {
    if (guide.includes("'''")) {
      throw new Error(
        "skill/agentcowork/member.md must not contain ''' (it is embedded in a TOML literal string)",
      );
    }
    assets.set('agentcowork/member.md', { body: stamp(guide), contentType: MARKDOWN });
  }
  for (const script of ['repo-info.sh', 'keep-alive.sh']) {
    const body = text(`agentcowork/scripts/${script}`);
    if (body !== undefined)
      assets.set(`agentcowork/scripts/${script}`, { body, contentType: SHELL });
  }
  const install = text('install.sh');
  if (install !== undefined) assets.set('install.sh', { body: install, contentType: SHELL });
  const prompt = text('prompt.md');
  if (prompt !== undefined) assets.set('prompt.md', { body: prompt, contentType: MARKDOWN });
  // Still holds HUB_PLACEHOLDER: the route fills in the address the agent fetched it from.
  const setup = text('setup.md');
  if (setup !== undefined) assets.set('setup.md', { body: stamp(setup), contentType: MARKDOWN });

  if (guide !== undefined) {
    const stampedGuide = stamp(guide).replace(/\n+$/, '');
    const guardian = text('agents/claude-guardian.md');
    if (guardian !== undefined) {
      // Do not give a short-lived guardian the full resident-member instructions or tool set.
      const start = stampedGuide.indexOf('## 10. Temporary guardian');
      if (start < 0 || !guardian.includes('<!-- GUARDIAN_GUIDE -->'))
        throw new Error('Missing guardian protocol or template marker');
      assets.set('agents/claude-guardian', {
        body: stamp(guardian).replace('<!-- GUARDIAN_GUIDE -->', () => stampedGuide.slice(start)),
        contentType: MARKDOWN,
      });
    }
    for (const client of AGENT_CLIENTS) {
      const file = client === 'codex' ? 'agents/codex.toml' : `agents/${client}.md`;
      const template = text(file);
      if (template === undefined) continue;
      if (!GUIDE_LINE.test(template)) {
        throw new Error(`skill/${file} has no "<!-- MEMBER_GUIDE -->" line`);
      }
      assets.set(`agents/${client}`, {
        // A function replacer keeps "$&" and friends in the guide literal.
        body: stamp(template).replace(GUIDE_LINE, () => stampedGuide),
        contentType: client === 'codex' ? 'application/toml; charset=utf-8' : MARKDOWN,
      });
    }
  }
  return { version, assets };
}
