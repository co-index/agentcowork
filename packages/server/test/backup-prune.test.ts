import { mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_BACKUP_INTERVAL_HOURS, loadConfig } from '../src/config.js';
import { BackupScheduler, MAX_TIMER_MS } from '../src/infra/backup-scheduler.js';

let dir: string;
let backupDir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'acw-prune-'));
  backupDir = join(dir, 'backups');
  mkdirSync(backupDir);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const old = (n: number) => `agentcowork-2026120${n}T000000Z.db`;

function scheduler(over: Partial<ConstructorParameters<typeof BackupScheduler>[0]> = {}) {
  return new BackupScheduler({
    dbPath: join(dir, 'x.db'),
    dir: backupDir,
    intervalMs: 3_600_000,
    keep: 1,
    now: () => Date.UTC(2026, 11, 9, 12, 0, 0),
    backup: async (_s, dest) => writeFileSync(dest, 'data'),
    ...over,
  });
}

const logs = () => vi.mocked(console.warn).mock.calls.map((c) => JSON.parse(String(c[0])));

describe('prune reporting', () => {
  it('counts only files really deleted and exposes failures', async () => {
    for (const n of [1, 2, 3]) writeFileSync(join(backupDir, old(n)), 'x');
    const s = scheduler({
      remove: (p) => {
        if (p.endsWith(old(2))) throw new Error('EPERM');
        unlinkSync(p);
      },
    });
    await s.runOnce();
    expect(readdirSync(backupDir)).toContain(old(2));
    expect(s.pruneFailures()).toBe(1);
    expect(s.status()).toMatchObject({ prune_failures: 1, last_prune_error: 'EPERM' });
    expect(logs()).toContainEqual(
      expect.objectContaining({ event: 'backup_ok', pruned: 2, prune_failed: 1 }),
    );
    expect(logs()).toContainEqual(
      expect.objectContaining({ event: 'backup_prune_failed', file: old(2) }),
    );
  });

  it('accumulates failures over runs and clears the last error once a prune succeeds', async () => {
    writeFileSync(join(backupDir, old(1)), 'x');
    let fail = true;
    let now = Date.UTC(2026, 11, 9, 12, 0, 0);
    const s = scheduler({
      now: () => now,
      remove: (p) => {
        if (fail) throw new Error('EPERM');
        unlinkSync(p);
      },
    });
    await s.runOnce();
    now += 60_000;
    await s.runOnce();
    expect(s.pruneFailures()).toBeGreaterThanOrEqual(2);
    fail = false;
    now += 60_000;
    await s.runOnce();
    expect(s.status().last_prune_error).toBeUndefined();
    expect(s.pruneFailures()).toBeGreaterThanOrEqual(2);
  });
});

describe('long intervals', () => {
  it('rejects an interval above the timer limit with a clear error', () => {
    expect(MAX_BACKUP_INTERVAL_HOURS * 3_600_000).toBeLessThan(MAX_TIMER_MS);
    expect(() =>
      loadConfig(
        'server',
        {},
        { AGENTCOWORK_BACKUP_INTERVAL_HOURS: String(MAX_BACKUP_INTERVAL_HOURS + 1) },
      ),
    ).toThrow(/AGENTCOWORK_BACKUP_INTERVAL_HOURS must be between 0 and 576/);
    expect(
      loadConfig('server', {}, { AGENTCOWORK_BACKUP_INTERVAL_HOURS: '576' }).backupIntervalHours,
    ).toBe(576);
  });

  it('chunks a wait longer than the timer limit instead of firing after 1 ms', async () => {
    vi.useFakeTimers();
    const backup = vi.fn(async (_s: string, dest: string) => writeFileSync(dest, 'data'));
    const s = scheduler({ backup, intervalMs: MAX_TIMER_MS * 2, firstDelayMs: MAX_TIMER_MS * 2 });
    s.start();
    await vi.advanceTimersByTimeAsync(MAX_TIMER_MS + 1000);
    expect(backup).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(MAX_TIMER_MS);
    expect(backup).toHaveBeenCalledTimes(1);
    s.stop();
  });
});
