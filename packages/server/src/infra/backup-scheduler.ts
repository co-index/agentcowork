import { existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { logEvent } from './log.js';
import { backupSqliteDatabase } from './db/sqlite-repository.js';

/** First backup this long after start, so a restart loop does not pile up backups (design 5.2). */
export const FIRST_BACKUP_DELAY_MS = 5 * 60_000;

const BACKUP_FILE = /^agentcowork-(\d{8}T\d{6}Z)\.db$/;

export interface BackupOptions {
  dbPath: string;
  dir: string;
  intervalMs: number;
  keep: number;
  firstDelayMs?: number;
  now?: () => number;
  /** Replaceable for tests; defaults to SQLite's online backup. */
  backup?: (source: string, destination: string) => Promise<void>;
  /** Replaceable for tests; defaults to `unlinkSync`. */
  remove?: (path: string) => void;
}

/** setTimeout fires after 1 ms when the delay exceeds this (2^31-1 ms, about 24.8 days). */
export const MAX_TIMER_MS = 2 ** 31 - 1;

export interface BackupStatus {
  enabled: true;
  /** Newest backup file in the directory, or undefined if there is none. */
  last?: { file: string; at: string; bytes: number };
  /** Set while the most recent attempt failed. */
  last_error?: string;
  /** Old backups that could not be deleted since start; the disk fills while this grows. */
  prune_failures: number;
  /** Set while the most recent prune left a file behind. */
  last_prune_error?: string;
  dir: string;
  interval_hours: number;
  keep: number;
}

/** `agentcowork-20261209T031500Z.db` for the given instant. */
export function backupFileName(ms: number): string {
  const stamp = new Date(ms)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
  return `agentcowork-${stamp}.db`;
}

/** Time encoded in a backup file name; the clock the scheduler runs on, unlike the file mtime. */
function backupFileTime(file: string): number | undefined {
  const m = /^agentcowork-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z\.db$/.exec(file);
  return m ? Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!) : undefined;
}

/**
 * Takes a consistent online backup of the database every `intervalMs` into `dir`, keeping the
 * newest `keep` files (design 5.2). Backups on the same volume guard against a bad migration or
 * corruption, not against losing the volume.
 */
export class BackupScheduler {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private lastError: string | undefined;
  private lastPruneError: string | undefined;
  private pruneFailureTotal = 0;
  private stopped = false;
  private readonly now: () => number;

  constructor(private readonly opts: BackupOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** Schedules the first backup; later ones follow every interval. */
  start(): void {
    const newest = this.newest();
    // A backup taken just before a restart counts: the next one is due an interval after it.
    const untilDue = newest ? newest.atMs + this.opts.intervalMs - this.now() : 0;
    const delay = Math.max(this.opts.firstDelayMs ?? FIRST_BACKUP_DELAY_MS, untilDue);
    this.schedule(delay);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** Resolves when a backup in progress has finished (used before closing the database). */
  async idle(): Promise<void> {
    await this.running;
  }

  /** Takes one backup now, prunes old ones and logs the outcome. Never throws. */
  runOnce(): Promise<void> {
    this.running ??= this.doBackup().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  status(): BackupStatus {
    const newest = this.newest();
    return {
      enabled: true,
      ...(newest
        ? {
            last: {
              file: newest.file,
              at: new Date(newest.atMs).toISOString(),
              bytes: newest.bytes,
            },
          }
        : {}),
      ...(this.lastError ? { last_error: this.lastError } : {}),
      prune_failures: this.pruneFailureTotal,
      ...(this.lastPruneError ? { last_prune_error: this.lastPruneError } : {}),
      dir: this.opts.dir,
      interval_hours: this.opts.intervalMs / 3_600_000,
      keep: this.opts.keep,
    };
  }

  /** Seconds since the newest backup, or undefined when there is none. */
  ageSeconds(): number | undefined {
    const newest = this.newest();
    return newest ? Math.max(0, (this.now() - newest.atMs) / 1000) : undefined;
  }

  /** Old backups that could not be deleted since start (for a metric). */
  pruneFailures(): number {
    return this.pruneFailureTotal;
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    // Longer waits are chunked: a delay above the timer limit would fire after 1 ms.
    const chunk = Math.min(delayMs, MAX_TIMER_MS);
    this.timer = setTimeout(() => {
      if (delayMs > chunk) return this.schedule(delayMs - chunk);
      void this.runOnce().finally(() => this.schedule(this.opts.intervalMs));
    }, chunk);
    this.timer.unref();
  }

  private async doBackup(): Promise<void> {
    const started = this.now();
    const name = backupFileName(started);
    const target = join(this.opts.dir, name);
    // Write under a temporary name so a crash never leaves a half file that looks like a backup.
    const partial = `${target}.partial`;
    try {
      mkdirSync(this.opts.dir, { recursive: true });
      await (this.opts.backup ?? backupSqliteDatabase)(this.opts.dbPath, partial);
      renameSync(partial, target);
      const bytes = statSync(target).size;
      this.lastError = undefined;
      const { deleted, failed } = this.prune();
      logEvent('backup_ok', {
        file: name,
        bytes,
        ms: this.now() - started,
        pruned: deleted.length,
        prune_failed: failed.length,
      });
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      try {
        if (existsSync(partial)) unlinkSync(partial);
      } catch {
        // Nothing more to do about a leftover partial file.
      }
      logEvent('backup_failed', { file: name, error: this.lastError });
    }
  }

  /** Backup files, oldest first (the names sort by time). */
  private files(): string[] {
    try {
      return readdirSync(this.opts.dir)
        .filter((f) => BACKUP_FILE.test(f))
        .sort();
    } catch {
      return [];
    }
  }

  private newest(): { file: string; atMs: number; bytes: number } | undefined {
    const file = this.files().at(-1);
    if (!file) return undefined;
    try {
      const st = statSync(join(this.opts.dir, file));
      return { file, atMs: backupFileTime(file) ?? st.mtimeMs, bytes: st.size };
    } catch {
      return undefined;
    }
  }

  /** Deletes backups beyond `keep`; reports what was really deleted and what could not be. */
  private prune(): { deleted: string[]; failed: string[] } {
    const files = this.files();
    const old = files.slice(0, Math.max(0, files.length - Math.max(1, this.opts.keep)));
    const remove = this.opts.remove ?? unlinkSync;
    const deleted: string[] = [];
    const failed: string[] = [];
    let lastError: string | undefined;
    for (const f of old) {
      try {
        remove(join(this.opts.dir, f));
        deleted.push(f);
      } catch (err) {
        failed.push(f);
        lastError = err instanceof Error ? err.message : String(err);
        logEvent('backup_prune_failed', { file: f, error: lastError });
      }
    }
    this.pruneFailureTotal += failed.length;
    this.lastPruneError = lastError;
    return { deleted, failed };
  }
}
