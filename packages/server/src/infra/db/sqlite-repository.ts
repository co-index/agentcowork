import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FeedbackSource } from '@agentcowork/shared';
import Database from 'better-sqlite3';
import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { AppError } from '../../domain/errors.js';
import type {
  BoardSection,
  Delivery,
  Feedback,
  FeedbackEvent,
  Message,
  NewMessage,
  Participant,
  RepoProfile,
  ReplyToken,
  Room,
  SearchMatch,
} from '../../domain/models.js';
import type { DevelopmentProgress } from '../../domain/development.js';
import type {
  FeedbackRecordResult,
  FeedbackStats,
  Repository,
  Reply,
} from '../../services/ports.js';
import { reopensOn } from '../../services/feedback-state.js';
import * as schema from './schema.js';

// Same relative depth from src/infra/db and dist/infra/db.
const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../drizzle');

/** Number of migrations this build ships (and applies on start); the hub's schema version. */
export function schemaVersion(): number {
  const journal = JSON.parse(readFileSync(join(MIGRATIONS_DIR, 'meta/_journal.json'), 'utf8')) as {
    entries: unknown[];
  };
  return journal.entries.length;
}

type Db = BetterSQLite3Database<typeof schema>;

/** Opens (and migrates) a SQLite database. Use ':memory:' for tests. */
export function openSqliteRepository(path: string): SqliteRepository {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const sqlite = new Database(path);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('busy_timeout = 5000');
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: MIGRATIONS_DIR });
  return new SqliteRepository(sqlite, db);
}

/** Copies a consistent SQLite snapshot while the source database may be in use. */
export async function backupSqliteDatabase(
  sourcePath: string,
  destinationPath: string,
): Promise<void> {
  if (sourcePath === ':memory:') throw new Error('Cannot back up an in-memory database');
  if (sourcePath === destinationPath) throw new Error('Backup destination must differ from source');
  mkdirSync(dirname(destinationPath), { recursive: true });
  const source = new Database(sourcePath, { readonly: true, fileMustExist: true });
  try {
    await source.backup(destinationPath);
  } finally {
    source.close();
  }
}

export class SqliteRepository implements Repository {
  constructor(
    private readonly sqlite: Database.Database,
    private readonly db: Db,
  ) {}

  /** A new Hub cannot vouch for any previous in-process development session. */
  expireApprovals(): void {
    const a = schema.participants.approval;
    this.db
      .update(schema.participants)
      .set({ approval: { state: 'required' } })
      .where(sql`json_extract(${a}, '$.state') in ('waiting', 'approved')`)
      .run();
  }

  async createRoom(room: Room): Promise<void> {
    try {
      this.db.insert(schema.rooms).values(room).run();
    } catch (err) {
      if (isUniqueViolation(err))
        throw new AppError('SLUG_TAKEN', `Room slug "${room.slug}" is taken`);
      throw err;
    }
  }

  async findRoom(idOrSlug: string): Promise<Room | undefined> {
    const row = this.db
      .select()
      .from(schema.rooms)
      .where(or(eq(schema.rooms.id, idOrSlug), eq(schema.rooms.slug, idOrSlug)))
      .get();
    return row as Room | undefined;
  }

  async updateRoom(id: string, patch: Partial<Omit<Room, 'id'>>): Promise<void> {
    this.db.update(schema.rooms).set(patch).where(eq(schema.rooms.id, id)).run();
  }

  async listRooms(statuses: Room['status'][]): Promise<Room[]> {
    const rows = this.db
      .select()
      .from(schema.rooms)
      .where(inArray(schema.rooms.status, statuses))
      .orderBy(desc(schema.rooms.lastMessageAt))
      .all();
    return rows as Room[];
  }

  async createParticipant(participant: Participant): Promise<void> {
    this.db.insert(schema.participants).values(participant).run();
  }

  async findParticipant(id: string): Promise<Participant | undefined> {
    const row = this.db
      .select()
      .from(schema.participants)
      .where(eq(schema.participants.id, id))
      .get();
    return row as Participant | undefined;
  }

  async listParticipants(roomId: string): Promise<Participant[]> {
    const rows = this.db
      .select()
      .from(schema.participants)
      .where(eq(schema.participants.roomId, roomId))
      .orderBy(schema.participants.joinedAt)
      .all();
    return rows as Participant[];
  }

  async updateParticipant(
    id: string,
    patch: Partial<Omit<Participant, 'id' | 'roomId'>>,
  ): Promise<void> {
    this.db.update(schema.participants).set(patch).where(eq(schema.participants.id, id)).run();
  }

  async bumpLastSeenSeq(id: string, seq: number): Promise<void> {
    this.db
      .update(schema.participants)
      .set({ lastSeenSeq: sql`max(${schema.participants.lastSeenSeq}, ${seq})` })
      .where(eq(schema.participants.id, id))
      .run();
  }

  bootSeats(): Map<string, 'offline' | 'waiting'> {
    const p = schema.participants,
      r = schema.rooms;
    const rows = this.db
      .select({ id: p.id, status: p.status })
      .from(p)
      .innerJoin(r, eq(p.roomId, r.id))
      .where(and(inArray(r.status, ['open', 'paused']), inArray(p.status, ['offline', 'waiting'])))
      .all();
    return new Map(rows.map((row) => [row.id, row.status === 'offline' ? 'offline' : 'waiting']));
  }

  async listStaleParticipants(cutoff: number): Promise<Participant[]> {
    const rows = this.db
      .select()
      .from(schema.participants)
      .where(
        and(
          inArray(schema.participants.status, ['online', 'waiting']),
          lt(schema.participants.lastSeenAt, cutoff),
        ),
      )
      .all();
    return rows as Participant[];
  }

  async appendMessage(
    message: NewMessage,
    development?: DevelopmentProgress,
    approval?: Participant['approval'],
  ): Promise<Message> {
    // better-sqlite3 transactions are synchronous, so seq allocation cannot interleave.
    return this.db.transaction((tx) => {
      const seq = this.maxSeq(tx, message.roomId) + 1;
      const row = { ...message, seq };
      // Who the host is right now decides later whether a reply closes a question (design 9.2).
      const host = tx
        .select({ id: schema.rooms.hostParticipantId })
        .from(schema.rooms)
        .where(eq(schema.rooms.id, message.roomId))
        .get();
      tx.insert(schema.messages)
        .values({ ...row, hostParticipantId: host?.id ?? null })
        .run();
      tx.update(schema.rooms)
        .set({ lastMessageAt: message.createdAt })
        .where(eq(schema.rooms.id, message.roomId))
        .run();
      if ((development || approval) && message.participantId) {
        tx.update(schema.participants)
          .set({ development, approval })
          .where(eq(schema.participants.id, message.participantId))
          .run();
      }
      return row;
    });
  }

  async currentSeq(roomId: string): Promise<number> {
    return this.maxSeq(this.db, roomId);
  }

  async countAgentMessages(roomId: string, afterSeq: number, participantId?: string) {
    const conds = [
      eq(schema.messages.roomId, roomId),
      gt(schema.messages.seq, afterSeq),
      eq(schema.messages.senderType, 'agent'),
    ];
    if (participantId) conds.push(eq(schema.messages.participantId, participantId));
    const row = this.db
      .select({ n: sql<number>`count(*)` })
      .from(schema.messages)
      .where(and(...conds))
      .get();
    return row?.n ?? 0;
  }

  async readyParticipants(roomId: string, afterSeq: number): Promise<Set<string>> {
    const rows = this.db
      .selectDistinct({ id: schema.messages.participantId })
      .from(schema.messages)
      .where(
        and(
          eq(schema.messages.roomId, roomId),
          gt(schema.messages.seq, afterSeq),
          eq(schema.messages.ready, true),
        ),
      )
      .all();
    return new Set(rows.flatMap((r) => (r.id ? [r.id] : [])));
  }

  async listMessages(
    roomId: string,
    query: { afterSeq?: number; beforeSeq?: number; limit: number },
  ): Promise<Message[]> {
    const conds = [eq(schema.messages.roomId, roomId)];
    if (query.afterSeq !== undefined) conds.push(gt(schema.messages.seq, query.afterSeq));
    if (query.beforeSeq !== undefined) conds.push(lt(schema.messages.seq, query.beforeSeq));
    const newestFirst = query.afterSeq === undefined;
    const rows = this.db
      .select()
      .from(schema.messages)
      .where(and(...conds))
      .orderBy(newestFirst ? desc(schema.messages.seq) : schema.messages.seq)
      .limit(query.limit)
      .all()
      .map(toMessage);
    return newestFirst ? rows.reverse() : rows;
  }

  async listReplies(roomId: string, afterSeq: number, limit: number): Promise<Reply[]> {
    return this.db
      .select()
      .from(schema.messages)
      .where(
        and(
          eq(schema.messages.roomId, roomId),
          gt(schema.messages.seq, afterSeq),
          ne(schema.messages.senderType, 'system'),
          // An answer either sets reply_to_seq or cites "seq N" in its text (LIKE ignores case).
          or(isNotNull(schema.messages.replyToSeq), sql`${schema.messages.content} LIKE '%seq%'`),
        ),
      )
      .orderBy(schema.messages.seq)
      .limit(limit)
      .all()
      .map((row) => ({ ...toMessage(row), hostAtPost: row.hostParticipantId }));
  }

  async listQuestions(roomId: string): Promise<Message[]> {
    return this.db
      .select()
      .from(schema.messages)
      .where(and(eq(schema.messages.roomId, roomId), eq(schema.messages.kind, 'question')))
      .orderBy(schema.messages.seq)
      .all()
      .map(toMessage);
  }

  async listBoard(roomId: string, keys?: string[]): Promise<BoardSection[]> {
    const conds = [eq(schema.boardSections.roomId, roomId)];
    if (keys?.length) conds.push(inArray(schema.boardSections.key, keys));
    return this.db
      .select()
      .from(schema.boardSections)
      .where(and(...conds))
      .orderBy(schema.boardSections.key)
      .all();
  }

  async writeBoardSection(
    section: Omit<BoardSection, 'version'>,
    baseVersion: number,
  ): Promise<
    { ok: true; section: BoardSection } | { ok: false; current: BoardSection | undefined }
  > {
    return this.db.transaction((tx) => {
      const current = tx
        .select()
        .from(schema.boardSections)
        .where(
          and(
            eq(schema.boardSections.roomId, section.roomId),
            eq(schema.boardSections.key, section.key),
          ),
        )
        .get();
      if ((current?.version ?? 0) !== baseVersion) return { ok: false as const, current };
      const row: BoardSection = { ...section, version: baseVersion + 1 };
      tx.insert(schema.boardSections)
        .values(row)
        .onConflictDoUpdate({
          target: [schema.boardSections.roomId, schema.boardSections.key],
          set: {
            content: row.content,
            version: row.version,
            updatedBy: row.updatedBy,
            updatedAt: row.updatedAt,
            basedOn: row.basedOn,
          },
        })
        .run();
      tx.insert(schema.boardHistory).values(row).run();
      return { ok: true as const, section: row };
    });
  }

  async listBoardHistory(roomId: string, key: string): Promise<BoardSection[]> {
    return this.db
      .select()
      .from(schema.boardHistory)
      .where(and(eq(schema.boardHistory.roomId, roomId), eq(schema.boardHistory.key, key)))
      .orderBy(desc(schema.boardHistory.version))
      .all();
  }

  async insertDelivery(
    delivery: Delivery,
    development?: DevelopmentProgress,
    approval?: Participant['approval'],
  ): Promise<void> {
    this.db.transaction((tx) => {
      tx.insert(schema.deliveries).values(delivery).run();
      if (development || approval) {
        tx.update(schema.participants)
          .set({ development, approval })
          .where(eq(schema.participants.id, delivery.participantId))
          .run();
      }
    });
  }

  async listDeliveries(roomId: string): Promise<Delivery[]> {
    return this.db
      .select()
      .from(schema.deliveries)
      .where(eq(schema.deliveries.roomId, roomId))
      .orderBy(desc(schema.deliveries.createdAt), sql`rowid desc`)
      .all();
  }

  async searchText(query: string, limit: number): Promise<SearchMatch[]> {
    // SQLite's LIKE ignores ASCII case and leaves other characters (Chinese) as they are.
    const pattern = `%${query.replace(/[\\%_]/g, '\\$&')}%`;
    const board = this.db
      .select({
        room: schema.rooms,
        key: schema.boardSections.key,
        text: schema.boardSections.content,
        updatedAt: schema.boardSections.updatedAt,
      })
      .from(schema.boardSections)
      .innerJoin(schema.rooms, eq(schema.rooms.id, schema.boardSections.roomId))
      .where(sql`${schema.boardSections.content} LIKE ${pattern} ESCAPE '\\'`)
      .orderBy(desc(schema.boardSections.updatedAt))
      .limit(limit)
      .all();
    const messages = this.db
      .select({
        room: schema.rooms,
        seq: schema.messages.seq,
        text: schema.messages.content,
        updatedAt: schema.messages.createdAt,
      })
      .from(schema.messages)
      .innerJoin(schema.rooms, eq(schema.rooms.id, schema.messages.roomId))
      .where(
        and(
          inArray(schema.messages.senderType, ['agent', 'human']),
          sql`${schema.messages.content} LIKE ${pattern} ESCAPE '\\'`,
        ),
      )
      .orderBy(desc(schema.messages.createdAt), desc(schema.messages.seq))
      .limit(limit)
      .all();
    const matches: SearchMatch[] = [
      ...board.map((b) => ({
        room: b.room as Room,
        source: 'board' as const,
        key: b.key,
        seq: null,
        text: b.text,
        updatedAt: b.updatedAt,
      })),
      ...messages.map((m) => ({
        room: m.room as Room,
        source: 'message' as const,
        key: null,
        seq: m.seq,
        text: m.text,
        updatedAt: m.updatedAt,
      })),
    ];
    return matches.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
  }

  async findRoomsByRepoNames(
    names: string[],
    excludeRoomId: string,
  ): Promise<{ room: Room; repo: string }[]> {
    if (names.length === 0) return [];
    const repoName = sql<string>`json_extract(${schema.participants.repo}, '$.name')`;
    const rows = this.db
      .selectDistinct({ room: schema.rooms, repo: repoName })
      .from(schema.participants)
      .innerJoin(schema.rooms, eq(schema.rooms.id, schema.participants.roomId))
      .where(and(inArray(repoName, names), sql`${schema.rooms.id} <> ${excludeRoomId}`))
      .all();
    return rows as { room: Room; repo: string }[];
  }

  async getRepoProfile(repo: string): Promise<RepoProfile | undefined> {
    return this.db
      .select()
      .from(schema.repoProfiles)
      .where(eq(schema.repoProfiles.repo, repo))
      .get();
  }

  async listRepoProfiles(): Promise<RepoProfile[]> {
    return this.db
      .select()
      .from(schema.repoProfiles)
      .orderBy(desc(schema.repoProfiles.updatedAt), schema.repoProfiles.repo)
      .all();
  }

  async writeRepoProfile(
    profile: Omit<RepoProfile, 'version'>,
    baseVersion: number,
  ): Promise<{ ok: true; profile: RepoProfile } | { ok: false; current: RepoProfile | undefined }> {
    return this.db.transaction((tx) => {
      const current = tx
        .select()
        .from(schema.repoProfiles)
        .where(eq(schema.repoProfiles.repo, profile.repo))
        .get();
      if ((current?.version ?? 0) !== baseVersion) return { ok: false as const, current };
      const row: RepoProfile = { ...profile, version: baseVersion + 1 };
      tx.insert(schema.repoProfiles)
        .values(row)
        .onConflictDoUpdate({
          target: schema.repoProfiles.repo,
          set: {
            content: row.content,
            version: row.version,
            updatedBy: row.updatedBy,
            roomId: row.roomId,
            updatedAt: row.updatedAt,
          },
        })
        .run();
      return { ok: true as const, profile: row };
    });
  }

  async insertReplyToken(token: ReplyToken): Promise<void> {
    this.db.insert(schema.replyTokens).values(token).run();
  }

  async consumeReplyToken(tokenHash: string, now: number): Promise<ReplyToken | undefined> {
    const row = this.db
      .update(schema.replyTokens)
      .set({ consumedAt: now })
      .where(
        and(eq(schema.replyTokens.tokenHash, tokenHash), isNull(schema.replyTokens.consumedAt)),
      )
      .returning()
      .get();
    return row;
  }

  async deleteExpiredReplyTokens(now: number): Promise<void> {
    this.db.delete(schema.replyTokens).where(lt(schema.replyTokens.expiresAt, now)).run();
  }

  async findFeedback(id: string): Promise<Feedback | undefined> {
    const row = this.db.select().from(schema.feedback).where(eq(schema.feedback.id, id)).get();
    return row as Feedback | undefined;
  }

  async listFeedback(query: {
    status?: Feedback['status'];
    category?: Feedback['category'];
    source?: FeedbackSource;
    limit: number;
  }): Promise<Feedback[]> {
    const conds = [];
    if (query.status) conds.push(eq(schema.feedback.status, query.status));
    if (query.category) conds.push(eq(schema.feedback.category, query.category));
    if (query.source) {
      // Rows from before events existed carry no source; the reporter name tells people apart.
      const legacy =
        query.source === 'human'
          ? sql`feedback.reporter like '% (human)'`
          : query.source === 'agent'
            ? sql`feedback.reporter not like '% (human)'`
            : sql`0`;
      conds.push(sql`(exists (select 1 from feedback_events where feedback_events.feedback_id = feedback.id
        and feedback_events.source = ${query.source})
        or (not exists (select 1 from feedback_events where feedback_events.feedback_id = feedback.id)
        and ${legacy}))`);
    }
    const rows = this.db
      .select()
      .from(schema.feedback)
      .where(and(...conds))
      .orderBy(
        desc(sql`coalesce(${schema.feedback.lastSeenAt}, ${schema.feedback.createdAt})`),
        sql`rowid desc`,
      )
      .limit(query.limit)
      .all();
    return rows as Feedback[];
  }

  async countFeedback(status: Feedback['status']): Promise<number> {
    const row = this.db
      .select({ n: sql<number>`count(*)` })
      .from(schema.feedback)
      .where(eq(schema.feedback.status, status))
      .get();
    return row?.n ?? 0;
  }

  async updateFeedback(
    id: string,
    patch: Partial<Pick<Feedback, 'status' | 'note' | 'resolvedAt' | 'regression' | 'fixedIn'>>,
  ): Promise<void> {
    this.db.update(schema.feedback).set(patch).where(eq(schema.feedback.id, id)).run();
  }

  async recordFeedback(input: {
    row: Feedback;
    event: FeedbackEvent;
    limit: { sources: FeedbackSource[]; since: number; max: number };
  }): Promise<FeedbackRecordResult> {
    const { row, event, limit } = input;
    // One synchronous transaction: the limit check, the merge and the insert cannot interleave.
    return this.db.transaction((tx) => {
      const same = tx
        .select()
        .from(schema.feedbackEvents)
        .where(eq(schema.feedbackEvents.id, event.id))
        .get();
      if (same) return { status: 'duplicate', feedbackId: same.feedbackId, eventId: same.id };

      const used = tx
        .select({ n: sql<number>`count(*)` })
        .from(schema.feedbackEvents)
        .where(
          and(
            eq(schema.feedbackEvents.userId, event.userId),
            inArray(schema.feedbackEvents.source, limit.sources),
            gt(schema.feedbackEvents.at, limit.since),
          ),
        )
        .get();
      if ((used?.n ?? 0) >= limit.max) return { status: 'limited' };

      const existing = row.fingerprint
        ? tx
            .select()
            .from(schema.feedback)
            .where(eq(schema.feedback.fingerprint, row.fingerprint))
            .get()
        : undefined;
      if (!existing) {
        tx.insert(schema.feedback).values(row).run();
        tx.insert(schema.feedbackEvents)
          .values({ ...event, feedbackId: row.id, detail: null })
          .run();
        return { status: 'created', feedbackId: row.id, eventId: event.id };
      }

      const reopen = reopensOn(
        existing.status as Feedback['status'],
        existing.fixedIn,
        event.hubVersion,
      );
      tx.update(schema.feedback)
        .set({
          lastSeenAt: event.at,
          ...(row.dataAffected && !existing.dataAffected ? { dataAffected: true } : {}),
          ...(reopen ? { status: 'open', resolvedAt: null, regression: true } : {}),
        })
        .where(eq(schema.feedback.id, existing.id))
        .run();
      tx.insert(schema.feedbackEvents)
        .values({
          ...event,
          feedbackId: existing.id,
          detail: event.detail === existing.detail ? null : event.detail,
        })
        .run();
      return {
        status: reopen ? 'reopened' : 'aggregated',
        feedbackId: existing.id,
        eventId: event.id,
      };
    });
  }

  async feedbackStats(ids: string[]): Promise<Map<string, FeedbackStats>> {
    const out = new Map<string, FeedbackStats>();
    if (ids.length === 0) return out;
    const e = schema.feedbackEvents;
    const totals = this.db
      .select({
        id: e.feedbackId,
        n: sql<number>`count(*)`,
        rooms: sql<number>`count(distinct ${e.roomId})`,
        members: sql<number>`count(distinct ${e.participantId})`,
        last: sql<number>`max(${e.at})`,
      })
      .from(e)
      .where(inArray(e.feedbackId, ids))
      .groupBy(e.feedbackId)
      .all();
    for (const t of totals) {
      out.set(t.id, {
        occurrences: t.n,
        roomCount: t.rooms,
        memberCount: t.members,
        lastSeenAt: t.last,
        sources: [],
      });
    }
    const sources = this.db
      .selectDistinct({ id: e.feedbackId, source: e.source })
      .from(e)
      .where(inArray(e.feedbackId, ids))
      .all();
    for (const r of sources) out.get(r.id)?.sources.push(r.source as FeedbackSource);
    return out;
  }

  async listFeedbackEvents(feedbackId: string, limit: number): Promise<FeedbackEvent[]> {
    const rows = this.db
      .select()
      .from(schema.feedbackEvents)
      .where(eq(schema.feedbackEvents.feedbackId, feedbackId))
      .orderBy(desc(schema.feedbackEvents.at), sql`rowid desc`)
      .limit(limit)
      .all();
    return rows as FeedbackEvent[];
  }

  async markFeedbackEventRecovered(eventId: string): Promise<string | undefined> {
    const e = schema.feedbackEvents;
    const row = this.db
      .update(e)
      .set({ recovered: true })
      .where(and(eq(e.id, eventId), eq(e.source, 'hub')))
      .returning({ feedbackId: e.feedbackId })
      .get();
    return row?.feedbackId;
  }

  async bumpAuthSeen(day: string, kind: string): Promise<void> {
    this.db
      .insert(schema.authSeen)
      .values({ day, kind, count: 1 })
      .onConflictDoUpdate({
        target: [schema.authSeen.day, schema.authSeen.kind],
        set: { count: sql`${schema.authSeen.count} + 1` },
      })
      .run();
  }

  async authSeenSince(sinceDay: string): Promise<Record<string, number>> {
    const rows = this.db
      .select({ kind: schema.authSeen.kind, n: sql<number>`sum(${schema.authSeen.count})` })
      .from(schema.authSeen)
      .where(sql`${schema.authSeen.day} >= ${sinceDay}`)
      .groupBy(schema.authSeen.kind)
      .all();
    return Object.fromEntries(rows.map((r) => [r.kind, r.n]));
  }

  async close(): Promise<void> {
    this.sqlite.close();
  }

  private maxSeq(db: Pick<Db, 'select'>, roomId: string): number {
    const row = db
      .select({ max: sql<number | null>`max(${schema.messages.seq})` })
      .from(schema.messages)
      .where(eq(schema.messages.roomId, roomId))
      .get();
    return row?.max ?? 0;
  }
}

/** Drops storage-only columns so they never leak into Message objects. */
function toMessage(row: typeof schema.messages.$inferSelect): Message {
  const { hostParticipantId: _host, ...message } = row;
  return message as Message;
}

function isUniqueViolation(err: unknown): boolean {
  const code = (err as { code?: string; cause?: { code?: string } })?.code;
  const causeCode = (err as { cause?: { code?: string } })?.cause?.code;
  return [code, causeCode].some((c) => c === 'SQLITE_CONSTRAINT_UNIQUE');
}
