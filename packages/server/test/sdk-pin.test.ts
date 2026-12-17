import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { describe, expect, it } from 'vitest';

/**
 * Session resume (design 9.1) reaches into private fields of the MCP SDK transport, because the
 * SDK has no public way to adopt a session id after a hub restart. The SDK is therefore pinned
 * to an exact version and upgraded only deliberately.
 */

const UPGRADE_HINT =
  'The MCP SDK changed its transport internals, and transports/mcp/endpoint.ts (adoptSessionId) ' +
  'relies on them to resume sessions agents still hold after a hub restart. Do not just bump the ' +
  'SDK: rework adoptSessionId, make test/session-resume.test.ts and test/session-reclaim.test.ts ' +
  'pass, then update this test (AGENTS.md, 向后兼容).';

describe('MCP SDK pin', () => {
  it('is an exact version in packages/server/package.json', () => {
    const pkg = JSON.parse(
      readFileSync(resolve(import.meta.dirname, '../package.json'), 'utf8'),
    ) as { dependencies: Record<string, string> };
    expect(pkg.dependencies['@modelcontextprotocol/sdk'], 'pin it without ^ or ~').toMatch(
      /^\d+\.\d+\.\d+$/,
    );
  });

  it('is the version installed', () => {
    const require = createRequire(import.meta.url);
    // Walk up from the resolved entry file to the SDK's own package.json.
    let dir = dirname(require.resolve('@modelcontextprotocol/sdk/server/streamableHttp.js'));
    const nameOf = (d: string): unknown =>
      existsSync(join(d, 'package.json'))
        ? (JSON.parse(readFileSync(join(d, 'package.json'), 'utf8')) as { name?: string }).name
        : undefined;
    while (nameOf(dir) !== '@modelcontextprotocol/sdk') dir = dirname(dir);
    const installed = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      name: string;
      version: string;
    };
    expect(installed.name).toBe('@modelcontextprotocol/sdk');
    const pkg = JSON.parse(
      readFileSync(resolve(import.meta.dirname, '../package.json'), 'utf8'),
    ) as { dependencies: Record<string, string> };
    expect(installed.version).toBe(pkg.dependencies['@modelcontextprotocol/sdk']);
  });

  it('still has the private transport fields session resume depends on', () => {
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
    const inner = (transport as unknown as { _webStandardTransport?: Record<string, unknown> })
      ._webStandardTransport;
    expect(inner, `_webStandardTransport is missing. ${UPGRADE_HINT}`).toBeDefined();
    expect(
      inner && '_initialized' in inner,
      `_initialized is missing on _webStandardTransport. ${UPGRADE_HINT}`,
    ).toBe(true);
    expect(inner!._initialized, `_initialized should start false. ${UPGRADE_HINT}`).toBe(false);
  });
});
