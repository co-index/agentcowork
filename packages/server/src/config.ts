import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_ROTATE_CHARS } from './services/context-meter.js';

export type Mode = 'host' | 'server';

/**
 * `none` turns authentication off; Server only, for trusted networks (design 11.3). `optional`
 * accepts a valid token or none at all and rejects a wrong token: the transition phase from
 * `none` to `token` (design 11.4).
 */
export type AuthMode = 'token' | 'optional' | 'none';

/** Longest backup interval: 24 days, under the setTimeout limit. */
export const MAX_BACKUP_INTERVAL_HOURS = 24 * 24;

/** Caps that keep a misbehaving or malicious token holder from exhausting the hub. */
export interface Limits {
  /** MCP sessions alive at once; idle ones are evicted first when full. */
  maxSessions: number;
  /** msg_wait calls suspended at once, across all rooms. */
  maxWaiters: number;
  /** Concurrent msg_wait calls per participant (a well-behaved agent uses one). */
  maxWaitsPerParticipant: number;
  /** Web UI event streams open at once. */
  maxEventStreams: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxSessions: 200,
  maxWaiters: 1000,
  maxWaitsPerParticipant: 4,
  maxEventStreams: 200,
};

export interface Config {
  mode: Mode;
  port: number;
  bind: string;
  /** SQLite file path, or ':memory:'. */
  dbPath: string;
  auth: AuthMode;
  /** Host bearer token; unset means generate a random token at startup. */
  token: string | undefined;
  publicUrl: string | undefined;
  /** Upper bound for a single msg_wait. */
  waitMaxSeconds: number;
  /** Inactivity after which a participant counts as offline (design 9.1). */
  offlineAfterSeconds: number;
  /** No msg_wait or request for this long shows a present agent as idle (design 9.1). */
  idleAfterSeconds: number;
  quietIdleSeconds: number;
  /** Interval for MCP progress notifications while msg_wait is suspended. */
  heartbeatSeconds: number;
  /** Maximum content characters returned by one msg_wait or sync error. */
  msgBatchMaxChars: number;
  /** How long a room waiting for a human answer stays open without messages (design 9.2). */
  humanWaitMinutes: number;
  /** Feedback reports one user may submit per hour (design 7.3). */
  feedbackPerHour: number;
  /** Content characters handed to a member before next_action says rotate; 0 disables (design 12.5). */
  rotateChars: number;
  /** Longest the hub waits for in-flight calls after SIGTERM before closing (design 9.3). */
  drainSeconds: number;
  /** Hours between scheduled database backups; 0 disables them (design 5.2). */
  backupIntervalHours: number;
  /** Seconds from start to the first scheduled backup (design 5.2). */
  backupFirstDelaySeconds: number;
  /** Where scheduled backups go; default `backups/` next to the database file. */
  backupDir: string;
  /** How many of the newest scheduled backups to keep. */
  backupKeep: number;
  /** Bearer token for GET /metrics; unset means the same authentication as /api (design 12.6). */
  metricsToken: string | undefined;
  /** Built Web UI directory, if any. */
  webRoot: string | undefined;
  limits: Limits;
}

export function loadConfig(
  mode: Mode,
  overrides: Partial<Config> = {},
  env: NodeJS.ProcessEnv = process.env,
): Config {
  const dbPath =
    env.AGENTCOWORK_DB ??
    (mode === 'host' ? join(homedir(), '.agentcowork', 'host.db') : '/data/agentcowork.db');
  const defaults: Config = {
    mode,
    port: intEnv(env.AGENTCOWORK_PORT, 7420),
    bind: env.AGENTCOWORK_BIND ?? '0.0.0.0',
    dbPath,
    auth: authEnv(env.AGENTCOWORK_AUTH),
    token: env.AGENTCOWORK_TOKEN || undefined,
    publicUrl: env.AGENTCOWORK_PUBLIC_URL || undefined,
    waitMaxSeconds: intEnv(env.AGENTCOWORK_WAIT_MAX_SECONDS, 240),
    offlineAfterSeconds: intEnv(env.AGENTCOWORK_OFFLINE_AFTER_SECONDS, 86_400),
    idleAfterSeconds: intEnv(env.AGENTCOWORK_IDLE_AFTER_SECONDS, 600),
    quietIdleSeconds: intEnv(env.AGENTCOWORK_QUIET_IDLE_SECONDS, 120),
    heartbeatSeconds: intEnv(env.AGENTCOWORK_HEARTBEAT_SECONDS, 15),
    msgBatchMaxChars: intEnv(env.AGENTCOWORK_MSG_BATCH_MAX_CHARS, 50_000),
    humanWaitMinutes: intEnv(env.AGENTCOWORK_HUMAN_WAIT_MINUTES, 480),
    feedbackPerHour: intEnv(env.AGENTCOWORK_FEEDBACK_PER_HOUR, 20),
    drainSeconds: intEnv(env.AGENTCOWORK_DRAIN_SECONDS, 10),
    rotateChars: intEnv(env.AGENTCOWORK_ROTATE_CHARS, DEFAULT_ROTATE_CHARS),
    backupIntervalHours: numberEnv(env.AGENTCOWORK_BACKUP_INTERVAL_HOURS, 24),
    backupFirstDelaySeconds: intEnv(env.AGENTCOWORK_BACKUP_FIRST_DELAY_SECONDS, 300),
    backupDir: env.AGENTCOWORK_BACKUP_DIR || '',
    backupKeep: intEnv(env.AGENTCOWORK_BACKUP_KEEP, 7),
    metricsToken: env.AGENTCOWORK_METRICS_TOKEN || undefined,
    webRoot: env.AGENTCOWORK_WEB_ROOT || defaultWebRoot(),
    limits: {
      maxSessions: intEnv(env.AGENTCOWORK_MAX_SESSIONS, DEFAULT_LIMITS.maxSessions),
      maxWaiters: intEnv(env.AGENTCOWORK_MAX_WAITERS, DEFAULT_LIMITS.maxWaiters),
      maxWaitsPerParticipant: intEnv(
        env.AGENTCOWORK_MAX_WAITS_PER_PARTICIPANT,
        DEFAULT_LIMITS.maxWaitsPerParticipant,
      ),
      maxEventStreams: intEnv(env.AGENTCOWORK_MAX_EVENT_STREAMS, DEFAULT_LIMITS.maxEventStreams),
    },
  };
  const merged = { ...defaults, ...stripUndefined(overrides) };
  // Next to the database the hub actually uses, also when --db overrides it.
  if (!merged.backupDir) merged.backupDir = join(dirname(merged.dbPath), 'backups');
  if (merged.waitMaxSeconds < 1) throw new Error('AGENTCOWORK_WAIT_MAX_SECONDS must be >= 1');
  if (merged.msgBatchMaxChars < 1) throw new Error('AGENTCOWORK_MSG_BATCH_MAX_CHARS must be >= 1');
  if (merged.humanWaitMinutes < 1) throw new Error('AGENTCOWORK_HUMAN_WAIT_MINUTES must be >= 1');
  if (merged.rotateChars < 0) throw new Error('AGENTCOWORK_ROTATE_CHARS must be >= 0');
  if (merged.drainSeconds < 0) throw new Error('AGENTCOWORK_DRAIN_SECONDS must be >= 0');
  if (merged.idleAfterSeconds < 60) throw new Error('AGENTCOWORK_IDLE_AFTER_SECONDS must be >= 60');
  if (merged.quietIdleSeconds < 30) throw new Error('AGENTCOWORK_QUIET_IDLE_SECONDS must be >= 30');
  // The timer limit is 2^31-1 ms (about 24.8 days); above it Node fires after 1 ms.
  if (merged.backupIntervalHours < 0 || merged.backupIntervalHours > MAX_BACKUP_INTERVAL_HOURS) {
    throw new Error(
      `AGENTCOWORK_BACKUP_INTERVAL_HOURS must be between 0 and ${MAX_BACKUP_INTERVAL_HOURS} (0 disables backups)`,
    );
  }
  if (merged.backupFirstDelaySeconds < 0) {
    throw new Error('AGENTCOWORK_BACKUP_FIRST_DELAY_SECONDS must be >= 0');
  }
  if (merged.backupKeep < 1) throw new Error('AGENTCOWORK_BACKUP_KEEP must be >= 1');
  if (merged.token !== undefined && merged.token.trim() === '') {
    throw new Error('AGENTCOWORK_TOKEN must not be empty');
  }
  if (merged.auth !== 'token' && mode !== 'server') {
    throw new Error(`AGENTCOWORK_AUTH=${merged.auth} is only supported by the serve command`);
  }
  return merged;
}

/** Offline threshold in ms; never shorter than one full wait plus a minute of local work. */
export function offlineAfterMs(config: Pick<Config, 'offlineAfterSeconds' | 'waitMaxSeconds'>) {
  return Math.max(config.offlineAfterSeconds, config.waitMaxSeconds + 60) * 1000;
}

/** Published package ships the UI in `web/`; in the monorepo it is `packages/web/dist`. */
function defaultWebRoot(): string | undefined {
  const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  return [join(pkgRoot, 'web'), join(pkgRoot, '..', 'web', 'dist')].find((dir) =>
    existsSync(join(dir, 'index.html')),
  );
}

function authEnv(value: string | undefined): AuthMode {
  if (value === undefined || value === '' || value === 'token') return 'token';
  if (value === 'none' || value === 'optional') return value;
  throw new Error(`AGENTCOWORK_AUTH must be "token", "optional" or "none", got "${value}"`);
}

function intEnv(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n)) throw new Error(`Expected an integer, got "${value}"`);
  return n;
}

function numberEnv(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`Expected a number, got "${value}"`);
  return n;
}

function stripUndefined<T extends object>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}
