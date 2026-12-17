import { readFileSync } from 'node:fs';
import { PROTOCOL_VERSION } from './domain/protocol.js';
import { schemaVersion } from './infra/db/sqlite-repository.js';
import { RULES_VERSION } from './services/rules.js';

/**
 * The hub's release version. It is read from packages/server/package.json (shipped in the image
 * and the npm package alike) and kept equal to the root package.json by a test (design 5.5).
 * Same relative depth from src/ and dist/.
 */
export const HUB_VERSION = (
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string;
  }
).version;

export interface VersionInfo {
  version: string;
  /** Git commit the image was built from (env AGENTCOWORK_COMMIT), when known. */
  commit?: string;
  skill_version: string | null;
  protocol_version: number;
  rules_version: string;
  schema_version: number;
}

export function versionInfo(
  skillVersion: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): VersionInfo {
  const commit = env.AGENTCOWORK_COMMIT?.trim();
  return {
    version: HUB_VERSION,
    ...(commit ? { commit } : {}),
    skill_version: skillVersion ?? null,
    protocol_version: PROTOCOL_VERSION,
    rules_version: RULES_VERSION,
    schema_version: schemaVersion(),
  };
}
