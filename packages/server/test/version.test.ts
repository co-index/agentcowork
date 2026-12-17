import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHub, type Hub } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { HostTokenAuth } from '../src/infra/auth/host-token-auth.js';
import { PROTOCOL_VERSION } from '../src/domain/protocol.js';
import { RULES_VERSION } from '../src/services/rules.js';
import { SERVER_INFO } from '../src/transports/mcp/tools.js';
import { HUB_VERSION, versionInfo } from '../src/version.js';

const ROOT = resolve(import.meta.dirname, '../../..');
const pkgVersion = (path: string) =>
  (JSON.parse(readFileSync(resolve(ROOT, path), 'utf8')) as { version: string }).version;

const auth = new HostTokenAuth();
let hub: Hub;
let base: string;

beforeAll(async () => {
  hub = createHub(
    loadConfig('host', { port: 0, bind: '127.0.0.1', dbPath: ':memory:', webRoot: undefined }),
    auth,
  );
  base = `http://127.0.0.1:${await hub.listen()}`;
});

afterAll(async () => {
  await hub.close();
});

describe('hub version (design 5.5)', () => {
  it('is one version across the root and every package', () => {
    const root = pkgVersion('package.json');
    expect(root).toMatch(/^\d+\.\d+\.\d+$/);
    for (const p of ['server', 'shared', 'web']) {
      expect(pkgVersion(`packages/${p}/package.json`), p).toBe(root);
    }
    expect(HUB_VERSION).toBe(root);
  });

  it('is reported over MCP, /healthz and /ping, keeping ok', async () => {
    expect(SERVER_INFO.version).toBe(HUB_VERSION);
    for (const path of ['/healthz', '/ping']) {
      const body = (await (await fetch(base + path)).json()) as { ok: boolean; version: string };
      expect(body).toEqual({ ok: true, version: HUB_VERSION });
    }
  });

  it('GET /api/version needs the token and lists every version', async () => {
    expect((await fetch(`${base}/api/version`)).status).toBe(401);
    const res = await fetch(`${base}/api/version`, {
      headers: { authorization: `Bearer ${auth.token}` },
    });
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      version: HUB_VERSION,
      protocol_version: PROTOCOL_VERSION,
      rules_version: RULES_VERSION,
    });
    expect(typeof body.schema_version).toBe('number');
    expect(body.schema_version).toBeGreaterThanOrEqual(11);
    expect('skill_version' in body).toBe(true);
  });

  it('adds the commit only when AGENTCOWORK_COMMIT is set', () => {
    expect('commit' in versionInfo('s', {})).toBe(false);
    expect(versionInfo('s', { AGENTCOWORK_COMMIT: 'abc1234' }).commit).toBe('abc1234');
  });
});
