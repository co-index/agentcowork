import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ERROR_CODES } from '@agentcowork/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHub, type Hub } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { HostTokenAuth } from '../src/infra/auth/host-token-auth.js';
import { schemaBreaks, schemaShape, type SchemaShape } from './compat-schema.js';
import { missingPaths, runScenario, type ResultShapes } from './compat-scenario.js';

/**
 * Backward-compatibility guards (AGENTS.md, design 9.3): a deploy happens while rooms are
 * discussing, and agents hold old skills. To change the baseline on purpose:
 *   UPDATE_COMPAT_BASELINE=1 pnpm vitest run packages/server/test/compat.test.ts
 * and explain the break in the commit message. The baseline records the tool inputs, the error
 * codes and the key paths of every tool's result; the migration journal fixture only ever grows.
 */

const BASELINE_PATH = resolve(import.meta.dirname, 'fixtures/mcp-compat-baseline.json');
const JOURNAL_PATH = resolve(import.meta.dirname, 'fixtures/migration-journal.json');
const DRIZZLE_DIR = resolve(import.meta.dirname, '../drizzle');

interface ToolShape {
  properties: string[];
  required: string[];
}
type Surface = Record<string, ToolShape>;
interface Baseline {
  tools: Surface;
  /** Every tool's input schema, path by path: type, required, enum (compat-schema.ts). */
  schemas: Record<string, SchemaShape>;
  error_codes: string[];
  /** Key paths of each tool's result in the scripted scenario (compat-scenario.ts). */
  results: ResultShapes;
}

const readBaseline = () => JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as Baseline;

/** Why the surface no longer covers the baseline; empty when it is compatible. */
export function surfaceBreaks(baseline: Surface, current: Surface): string[] {
  const breaks: string[] = [];
  for (const [name, old] of Object.entries(baseline)) {
    const now = current[name];
    if (!now) {
      breaks.push(`tool ${name} is gone`);
      continue;
    }
    for (const prop of old.properties) {
      if (!now.properties.includes(prop)) breaks.push(`${name}: parameter ${prop} was removed`);
      else if (!old.required.includes(prop) && now.required.includes(prop)) {
        breaks.push(`${name}: optional parameter ${prop} became required`);
      }
    }
    for (const prop of now.required) {
      // A brand-new parameter must be optional too, or old callers break.
      if (!old.properties.includes(prop)) breaks.push(`${name}: new parameter ${prop} is required`);
    }
  }
  return breaks;
}

/** Migrations written before the append-only rule; they ran everywhere already. */
const GRANDFATHERED_MIGRATIONS = new Set([
  '0000_init.sql',
  '0001_m2_board_stages.sql',
  '0002_presence_last_seen_seq.sql',
  '0003_human_sender_role.sql',
  '0004_feedback.sql',
  '0005_board_based_on.sql',
  '0006_participant_handle.sql',
  '0007_participant_rules_version.sql',
  '0008_participant_owner.sql',
  '0009_deliveries.sql',
  '0010_repo_profiles.sql',
]);

const DESTRUCTIVE_SQL = /\b(?:DROP|RENAME|ALTER\s+COLUMN)\b/i;

/** The destructive statements in a migration, ignoring SQL comments. */
export function destructiveStatements(sql: string): string[] {
  const code = sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
  return code
    .split(';')
    .map((s) => s.trim())
    .filter((s) => DESTRUCTIVE_SQL.test(s));
}

let hub: Hub;
let client: Client;
let connectAgent: () => Promise<Client>;

beforeAll(async () => {
  const auth = new HostTokenAuth();
  hub = createHub(
    loadConfig('host', { port: 0, bind: '127.0.0.1', dbPath: ':memory:', waitMaxSeconds: 1 }),
    auth,
  );
  const port = await hub.listen();
  connectAgent = async () => {
    const c = new Client({ name: 'compat', version: '0.0.0' });
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${auth.token}` } },
      }),
    );
    return c;
  };
  client = await connectAgent();
});

afterAll(async () => {
  await client.close();
  await hub.close();
});

async function currentSchemas(): Promise<Record<string, SchemaShape>> {
  const all: Record<string, SchemaShape> = {};
  for (const tool of (await client.listTools()).tools)
    all[tool.name] = schemaShape(tool.inputSchema);
  return Object.fromEntries(Object.entries(all).sort(([a], [b]) => a.localeCompare(b)));
}

async function currentSurface(): Promise<Surface> {
  const surface: Surface = {};
  for (const tool of (await client.listTools()).tools) {
    const schema = tool.inputSchema as { properties?: object; required?: string[] };
    surface[tool.name] = {
      properties: Object.keys(schema.properties ?? {}).sort(),
      required: [...(schema.required ?? [])].sort(),
    };
  }
  return Object.fromEntries(Object.entries(surface).sort(([a], [b]) => a.localeCompare(b)));
}

describe('MCP tool surface', () => {
  it('keeps every baseline tool and parameter, and no optional one becomes required', async () => {
    const tools = await currentSurface();
    if (process.env.UPDATE_COMPAT_BASELINE) {
      const baseline: Baseline = {
        tools,
        schemas: await currentSchemas(),
        error_codes: [...ERROR_CODES],
        results: await runScenario(),
      };
      writeFileSync(BASELINE_PATH, JSON.stringify(baseline, null, 2) + '\n');
    }
    const baseline = readBaseline();
    expect(surfaceBreaks(baseline.tools, tools), 'incompatible tool change').toEqual([]);

    const added = Object.keys(tools).filter((n) => !baseline.tools[n]);
    const grown = Object.entries(tools).flatMap(([n, t]) =>
      (baseline.tools[n]
        ? t.properties.filter((p) => !baseline.tools[n]!.properties.includes(p))
        : []
      ).map((p) => `${n}.${p}`),
    );
    if (added.length || grown.length) {
      console.info(
        `New tools/parameters (${[...added, ...grown].join(', ')}): add them to the baseline with ` +
          'UPDATE_COMPAT_BASELINE=1 pnpm vitest run packages/server/test/compat.test.ts',
      );
    }
  });

  it('keeps every nested path, type and enum value; nothing optional becomes required', async () => {
    const baseline = readBaseline();
    expect(
      schemaBreaks(baseline.schemas, await currentSchemas()),
      'incompatible input schema',
    ).toEqual([]);
  });

  it('detects nested, type and enum breaks (self-test)', () => {
    const shape = (o: SchemaShape) => ({ t: o });
    const base = shape({
      client: { type: ['object'], required: false },
      'client.mode': { type: ['string'], required: false, enum: ['a', 'b'] },
    });
    expect(schemaBreaks(base, base)).toEqual([]);
    expect(
      schemaBreaks(
        base,
        shape({
          ...base.t,
          'client.mode': { type: ['string', 'null'], required: false, enum: ['a', 'b', 'c'] },
          'client.x': { type: ['string'], required: false },
        }),
      ),
    ).toEqual([]);
    expect(schemaBreaks(base, shape({ client: base.t.client! }))).toEqual([
      't: client.mode was removed',
    ]);
    expect(
      schemaBreaks(
        base,
        shape({ ...base.t, 'client.mode': { ...base.t['client.mode']!, required: true } }),
      ),
    ).toEqual(['t: client.mode became required']);
    expect(
      schemaBreaks(
        base,
        shape({ ...base.t, 'client.mode': { ...base.t['client.mode']!, type: ['number'] } }),
      ),
    ).toEqual(['t: client.mode no longer accepts type string']);
    expect(
      schemaBreaks(
        base,
        shape({ ...base.t, 'client.mode': { ...base.t['client.mode']!, enum: ['a'] } }),
      ),
    ).toEqual(['t: client.mode lost enum values b']);
    expect(
      schemaBreaks(
        shape({ p: { type: ['string'], required: false } }),
        shape({ p: { type: ['string'], required: false, enum: ['a'] } }),
      ),
    ).toEqual(['t: p lost enum values (any value)']);
  });

  it('detects removals and optional-to-required changes (self-test)', () => {
    const base: Surface = {
      a: { properties: ['x', 'y'], required: ['x'] },
      b: { properties: ['z'], required: [] },
    };
    expect(surfaceBreaks(base, base)).toEqual([]);
    expect(
      surfaceBreaks(base, {
        a: { properties: ['x', 'y', 'n'], required: ['x'] },
        b: { properties: ['z'], required: [] },
        c: { properties: [], required: [] },
      }),
    ).toEqual([]);
    expect(surfaceBreaks(base, { a: base.a! })).toEqual(['tool b is gone']);
    expect(surfaceBreaks(base, { ...base, a: { properties: ['x'], required: ['x'] } })).toEqual([
      'a: parameter y was removed',
    ]);
    expect(
      surfaceBreaks(base, { ...base, a: { properties: ['x', 'y'], required: ['x', 'y'] } }),
    ).toEqual(['a: optional parameter y became required']);
    expect(
      surfaceBreaks(base, { ...base, a: { properties: ['x', 'y', 'n'], required: ['x', 'n'] } }),
    ).toEqual(['a: new parameter n is required']);
  });

  it('has the baseline of all 15 tools', () => {
    const baseline = readBaseline();
    expect(Object.keys(baseline.tools).length).toBeGreaterThanOrEqual(15);
  });
});

describe('MCP tool results', () => {
  it('still returns every key path the baseline recorded; new keys are fine', async () => {
    const baseline = readBaseline();
    const current = await runScenario();
    expect(
      missingPaths(baseline.results, current),
      'a result field agents may rely on is gone: keep it, or update the baseline on purpose',
    ).toEqual([]);
    const added = Object.entries(current).flatMap(([tool, paths]) =>
      paths.filter((p) => !(baseline.results[tool] ?? []).includes(p)).map((p) => `${tool}.${p}`),
    );
    if (added.length) {
      console.info(
        `New result fields (${added.join(', ')}): add them to the baseline with ` +
          'UPDATE_COMPAT_BASELINE=1 pnpm vitest run packages/server/test/compat.test.ts',
      );
    }
  });

  it('covers every tool, so no result is left unwatched', () => {
    const baseline = readBaseline();
    expect(Object.keys(baseline.results).sort()).toEqual(Object.keys(baseline.tools).sort());
  });

  it('gives the same key paths on every run (deterministic scenario)', async () => {
    expect(await runScenario()).toEqual(await runScenario());
  });

  it('detects a missing key path (self-test)', () => {
    expect(missingPaths({ t: ['a', 'a.b'] }, { t: ['a', 'a.b', 'a.c'] })).toEqual([]);
    expect(missingPaths({ t: ['a', 'a.b'] }, { t: ['a'] })).toEqual(['t: a.b']);
    expect(missingPaths({ t: ['a'] }, {})).toEqual(['t: a']);
  });
});

describe('error codes', () => {
  it('keeps every code agents may already handle', () => {
    const baseline = readBaseline();
    expect(
      baseline.error_codes.filter((c) => !(ERROR_CODES as readonly string[]).includes(c)),
    ).toEqual([]);
  });
});

describe('database migrations', () => {
  it('new migrations only add: no DROP, RENAME or ALTER COLUMN', () => {
    const files = readdirSync(DRIZZLE_DIR).filter((f) => f.endsWith('.sql'));
    const offenders = files
      .filter((f) => !GRANDFATHERED_MIGRATIONS.has(f))
      .flatMap((f) =>
        destructiveStatements(readFileSync(join(DRIZZLE_DIR, f), 'utf8')).map((s) => `${f}: ${s}`),
      );
    expect(offenders, 'split destructive changes over two releases (AGENTS.md)').toEqual([]);
  });

  it('every migration up to 0010 is on the grandfathered list', () => {
    const old = readdirSync(DRIZZLE_DIR).filter((f) => f.endsWith('.sql') && f <= '0010');
    for (const f of old) expect(GRANDFATHERED_MIGRATIONS.has(f), f).toBe(true);
  });

  it('the scanner flags destructive statements and ignores comments (self-test)', () => {
    expect(destructiveStatements('ALTER TABLE t ADD COLUMN c text;')).toEqual([]);
    expect(destructiveStatements('-- DROP TABLE t;\nCREATE TABLE a (id text);')).toEqual([]);
    expect(destructiveStatements('/* rename later */ CREATE INDEX i ON t(c);')).toEqual([]);
    expect(destructiveStatements('drop table t;')).toHaveLength(1);
    expect(destructiveStatements('ALTER TABLE t RENAME COLUMN a TO b;')).toHaveLength(1);
    expect(destructiveStatements('ALTER TABLE t ALTER COLUMN a SET NOT NULL;')).toHaveLength(1);
    expect(
      destructiveStatements('ALTER TABLE t DROP COLUMN a;\n--> statement-breakpoint\n'),
    ).toHaveLength(1);
  });
});

interface JournalEntry {
  tag: string;
  hash: string;
}

/** The migrations on disk as drizzle records them: journal order, sha256 of each SQL file. */
function migrationsOnDisk(): JournalEntry[] {
  const journal = JSON.parse(readFileSync(join(DRIZZLE_DIR, 'meta/_journal.json'), 'utf8')) as {
    entries: { tag: string }[];
  };
  return journal.entries.map(({ tag }) => ({
    tag,
    hash: createHash('sha256')
      .update(readFileSync(join(DRIZZLE_DIR, `${tag}.sql`)))
      .digest('hex'),
  }));
}

describe('migration journal is append-only', () => {
  it('keeps every released migration (tag and content) unchanged, in order', () => {
    const disk = migrationsOnDisk();
    if (process.env.UPDATE_COMPAT_BASELINE) {
      // Only ever appends: an edited old migration must be reverted, not re-recorded.
      const recorded = JSON.parse(readFileSync(JOURNAL_PATH, 'utf8')) as JournalEntry[];
      writeFileSync(
        JOURNAL_PATH,
        JSON.stringify([...recorded, ...disk.slice(recorded.length)], null, 2) + '\n',
      );
    }
    const recorded = JSON.parse(readFileSync(JOURNAL_PATH, 'utf8')) as JournalEntry[];
    for (const [i, old] of recorded.entries()) {
      expect(disk[i], `migration #${i} ${old.tag} is gone or reordered`).toBeDefined();
      expect(disk[i]!.tag, `migration #${i} was renamed`).toBe(old.tag);
      expect(
        disk[i]!.hash,
        `${old.tag}.sql was edited after release: never change an applied migration, add a new one`,
      ).toBe(old.hash);
    }
    if (disk.length > recorded.length) {
      console.info(
        `New migrations (${disk
          .slice(recorded.length)
          .map((m) => m.tag)
          .join(', ')}): record them with ` +
          'UPDATE_COMPAT_BASELINE=1 pnpm vitest run packages/server/test/compat.test.ts',
      );
    }
  });
});
