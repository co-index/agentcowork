import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHub } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { HostTokenAuth } from '../src/infra/auth/host-token-auth.js';
import {
  BackupScheduler,
  FIRST_BACKUP_DELAY_MS,
  backupFileName,
} from '../src/infra/backup-scheduler.js';
import { openSqliteRepository } from '../src/infra/db/sqlite-repository.js';

let dir: string;
let dbPath: string;
let backupDir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'acw-backup-'));
  dbPath = join(dir, 'agentcowork.db');
  backupDir = join(dir, 'backups');
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

async function seedRoom(): Promise<void> {
  const repo = openSqliteRepository(dbPath);
  await repo.createRoom({
    id: 'r1',
    slug: 'REQ-1',
    title: 'Backup me',
    type: 'feature',
    status: 'open',
    stage: 'discuss',
    hostId: null,
    settings: {},
    createdBy: 'u',
    createdAt: 1,
    lastMessageAt: 1,
    pausedAt: null,
    closedAt: null,
  } as never);
  await repo.close();
}

const files = () => readdirSync(backupDir).sort();

function scheduler(over: Partial<ConstructorParameters<typeof BackupScheduler>[0]> = {}) {
  return new BackupScheduler({
    dbPath,
    dir: backupDir,
    intervalMs: 3_600_000,
    keep: 3,
    ...over,
  });
}

describe('scheduled backups (design 5.2)', () => {
  it('names files by UTC timestamp', () => {
    expect(backupFileName(Date.UTC(2026, 11, 9, 3, 15, 7))).toBe('agentcowork-20261209T031507Z.db');
  });

  it('writes a consistent backup that opens with the same rows', async () => {
    await seedRoom();
    const s = scheduler();
    await s.runOnce();
    const [file] = files();
    expect(file).toMatch(/^agentcowork-\d{8}T\d{6}Z\.db$/);
    const copy = new Database(join(backupDir, file!), { readonly: true });
    const rows = copy.prepare('select slug, title from rooms').all();
    copy.close();
    expect(rows).toEqual([{ slug: 'REQ-1', title: 'Backup me' }]);
    expect(s.status().last).toMatchObject({ file, bytes: statSync(join(backupDir, file!)).size });
    expect(s.ageSeconds()).toBeLessThan(5);
  });

  it('keeps only the newest N backups', async () => {
    await seedRoom();
    let now = Date.UTC(2026, 11, 9, 0, 0, 0);
    const s = scheduler({ now: () => now });
    for (let i = 0; i < 5; i++) {
      await s.runOnce();
      now += 60_000;
    }
    expect(files()).toEqual([
      'agentcowork-20261209T000200Z.db',
      'agentcowork-20261209T000300Z.db',
      'agentcowork-20261209T000400Z.db',
    ]);
  });

  it('ignores unrelated files in the directory when pruning', async () => {
    await seedRoom();
    await scheduler().runOnce();
    writeFileSync(join(backupDir, 'notes.txt'), 'keep me');
    let now = Date.UTC(2030, 0, 1);
    const s = scheduler({ keep: 1, now: () => now });
    await s.runOnce();
    now += 1000;
    await s.runOnce();
    expect(files().filter((f) => f.endsWith('.db'))).toHaveLength(1);
    expect(files()).toContain('notes.txt');
  });

  it('runs the first backup after the delay and then every interval', async () => {
    await seedRoom();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-12-09T00:00:00Z'));
    const backup = vi.fn(async (_src: string, dest: string) => {
      writeFileSync(dest, 'x');
    });
    const s = scheduler({ backup, intervalMs: 3_600_000 });
    s.start();
    expect(backup).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(FIRST_BACKUP_DELAY_MS - 1000);
    expect(backup).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(backup).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(backup).toHaveBeenCalledTimes(2);
    s.stop();
    await vi.advanceTimersByTimeAsync(2 * 3_600_000);
    expect(backup).toHaveBeenCalledTimes(2);
  });

  it('waits out the interval when a recent backup exists, so restarts do not pile up backups', async () => {
    await seedRoom();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-12-09T00:00:00Z'));
    const backup = vi.fn(async (_src: string, dest: string) => {
      writeFileSync(dest, 'x');
    });
    const first = scheduler({ backup });
    await first.runOnce();
    expect(backup).toHaveBeenCalledTimes(1);
    // "Restart" ten minutes later: the next backup is due an hour after the last one.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const second = scheduler({ backup });
    second.start();
    await vi.advanceTimersByTimeAsync(40 * 60_000);
    expect(backup).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 1000);
    expect(backup).toHaveBeenCalledTimes(2);
    second.stop();
  });

  it('reports a failure without throwing and leaves no partial file', async () => {
    const s = scheduler({
      backup: async (_src, dest) => {
        writeFileSync(dest, 'half');
        throw new Error('disk full');
      },
    });
    await s.runOnce();
    expect(s.status().last_error).toBe('disk full');
    expect(s.status().last).toBeUndefined();
    expect(existsSync(backupDir) ? files() : []).toEqual([]);
    const logged = vi.mocked(console.warn).mock.calls.map((c) => JSON.parse(String(c[0])));
    expect(logged).toContainEqual(expect.objectContaining({ event: 'backup_failed' }));
  });

  it('logs a structured event on success', async () => {
    await seedRoom();
    await scheduler().runOnce();
    const logged = vi.mocked(console.warn).mock.calls.map((c) => JSON.parse(String(c[0])));
    expect(logged).toContainEqual(expect.objectContaining({ event: 'backup_ok', pruned: 0 }));
  });
});

describe('backup configuration', () => {
  it('defaults to every 24 hours, keeping 7, in backups/ next to the database', () => {
    const c = loadConfig('server', { dbPath: '/data/agentcowork.db' }, {});
    expect(c.backupIntervalHours).toBe(24);
    expect(c.backupKeep).toBe(7);
    expect(c.backupDir).toBe('/data/backups');
  });

  it('reads the environment', () => {
    const c = loadConfig(
      'server',
      {},
      {
        AGENTCOWORK_DB: '/x/y.db',
        AGENTCOWORK_BACKUP_INTERVAL_HOURS: '6',
        AGENTCOWORK_BACKUP_KEEP: '2',
        AGENTCOWORK_BACKUP_DIR: '/mnt/off',
      },
    );
    expect([c.backupIntervalHours, c.backupKeep, c.backupDir]).toEqual([6, 2, '/mnt/off']);
  });

  it('the hub does not schedule backups when disabled or for :memory:', async () => {
    for (const over of [{ backupIntervalHours: 0, dbPath }, { dbPath: ':memory:' }]) {
      const hub = createHub(
        loadConfig(
          'host',
          { port: 0, bind: '127.0.0.1', backupDir, backupFirstDelaySeconds: 0, ...over },
          {},
        ),
        new HostTokenAuth(),
      );
      await hub.listen();
      await new Promise((r) => setTimeout(r, 150));
      await hub.close();
      expect(existsSync(backupDir)).toBe(false);
    }
  });

  it('the hub backs up on schedule and deploy-check shows the latest backup', async () => {
    const auth = new HostTokenAuth();
    const hub = createHub(
      loadConfig(
        'host',
        { port: 0, bind: '127.0.0.1', dbPath, backupDir, backupFirstDelaySeconds: 0 },
        {},
      ),
      auth,
    );
    const port = await hub.listen();
    const url = `http://127.0.0.1:${port}/api/admin/deploy-check`;
    const headers = { authorization: `Bearer ${auth.token}` };
    await vi.waitFor(async () => {
      const body = (await (await fetch(url, { headers })).json()) as {
        backup: { enabled: boolean; keep: number; last?: { bytes: number } };
      };
      expect(body.backup).toMatchObject({ enabled: true, keep: 7 });
      expect(body.backup.last?.bytes).toBeGreaterThan(0);
    });
    const metrics = await hub.services.metrics.render();
    expect(metrics).toMatch(/agentcowork_backup_age_seconds [0-9.]+/);
    await hub.close();
  });
});
