import type { FeedbackSource } from '@agentcowork/shared';
import type { DevelopmentProgress } from '../domain/development.js';
import type {
  BoardSection,
  Delivery,
  Feedback,
  FeedbackEvent,
  Message,
  NewMessage,
  Participant,
  Principal,
  ReplyToken,
  RepoProfile,
  Room,
  SearchMatch,
} from '../domain/models.js';

/**
 * Storage port. v1 is SQLite (infra/db); a PostgreSQL implementation can be dropped in later.
 * Methods are async so that network-backed stores fit the same interface.
 */
/** A message with the host the room had when it was stored (null for older messages). */
export type Reply = Message & { hostAtPost: string | null };

export interface Repository {
  /** Throws AppError('SLUG_TAKEN') if the slug already exists. */
  createRoom(room: Room): Promise<void>;
  findRoom(idOrSlug: string): Promise<Room | undefined>;
  updateRoom(id: string, patch: Partial<Omit<Room, 'id'>>): Promise<void>;
  /** Rooms with one of the given statuses, most recently active first. */
  listRooms(statuses: Room['status'][]): Promise<Room[]>;

  createParticipant(participant: Participant): Promise<void>;
  findParticipant(id: string): Promise<Participant | undefined>;
  listParticipants(roomId: string): Promise<Participant[]>;
  /** Minimal evidence from still-open rooms at boot, never a guess based on a stale clock. */
  bootSeats(): Map<string, 'offline' | 'waiting'>;
  updateParticipant(id: string, patch: Partial<Omit<Participant, 'id' | 'roomId'>>): Promise<void>;
  /** Raises lastSeenSeq to `seq` if higher (never lowers it). */
  bumpLastSeenSeq(id: string, seq: number): Promise<void>;
  /** Online or waiting participants not seen since `cutoff`, across all rooms. */
  listStaleParticipants(cutoff: number): Promise<Participant[]>;

  /**
   * Atomically allocates the next seq, stores the message and bumps room.lastMessageAt. With
   * `development`, the sender's progress is saved in the same transaction (design 8.8).
   */
  appendMessage(
    message: NewMessage,
    development?: DevelopmentProgress,
    approval?: Participant['approval'],
  ): Promise<Message>;
  currentSeq(roomId: string): Promise<number>;
  /** Counts agent messages after `afterSeq`, optionally from a single participant. */
  countAgentMessages(roomId: string, afterSeq: number, participantId?: string): Promise<number>;
  /** Participants that posted a ready=true message after `afterSeq`. */
  readyParticipants(roomId: string, afterSeq: number): Promise<Set<string>>;
  /** Ascending by seq. `beforeSeq` with no `afterSeq` returns the latest `limit` messages before it. */
  listMessages(
    roomId: string,
    query: { afterSeq?: number; beforeSeq?: number; limit: number },
  ): Promise<Message[]>;

  /**
   * Non-system messages after `afterSeq` that could answer a question (they set reply_to_seq or
   * mention "seq" in the text), ascending, at most `limit`; page by passing the last seq.
   */
  listReplies(roomId: string, afterSeq: number, limit: number): Promise<Reply[]>;

  /** All kind=question messages of the room, ascending by seq. */
  listQuestions(roomId: string): Promise<Message[]>;

  listBoard(roomId: string, keys?: string[]): Promise<BoardSection[]>;
  /**
   * Optimistic write: succeeds only if the stored version equals `baseVersion` (0 = new section).
   * Appends to board history. Returns the stored section, or the current one on conflict.
   */
  writeBoardSection(
    section: Omit<BoardSection, 'version'>,
    baseVersion: number,
  ): Promise<
    { ok: true; section: BoardSection } | { ok: false; current: BoardSection | undefined }
  >;
  listBoardHistory(roomId: string, key: string): Promise<BoardSection[]>;

  /** With `development`, the reporting member's progress is saved in the same transaction. */
  insertDelivery(
    delivery: Delivery,
    development?: DevelopmentProgress,
    approval?: Participant['approval'],
  ): Promise<void>;
  /** Every delivery of the room, newest first. */
  listDeliveries(roomId: string): Promise<Delivery[]>;

  /**
   * Case-insensitive substring search over the current board sections of every room and over agent
   * and human messages (not system ones). Newest first, at most `limit` matches.
   */
  searchText(query: string, limit: number): Promise<SearchMatch[]>;
  /** Rooms (other than `excludeRoomId`) that had a participant, in any status, with one of these repo names. */
  findRoomsByRepoNames(
    names: string[],
    excludeRoomId: string,
  ): Promise<{ room: Room; repo: string }[]>;

  getRepoProfile(repo: string): Promise<RepoProfile | undefined>;
  /** All profiles, most recently updated first. */
  listRepoProfiles(): Promise<RepoProfile[]>;
  /** Optimistic write like writeBoardSection: succeeds only if the stored version equals `baseVersion`. */
  writeRepoProfile(
    profile: Omit<RepoProfile, 'version'>,
    baseVersion: number,
  ): Promise<{ ok: true; profile: RepoProfile } | { ok: false; current: RepoProfile | undefined }>;

  insertReplyToken(token: ReplyToken): Promise<void>;
  /** Marks the token consumed and returns it, or undefined if missing / already consumed. */
  consumeReplyToken(tokenHash: string, now: number): Promise<ReplyToken | undefined>;
  deleteExpiredReplyTokens(now: number): Promise<void>;

  findFeedback(id: string): Promise<Feedback | undefined>;
  /** Newest occurrence first. `source` keeps feedback with at least one event from it. */
  listFeedback(query: {
    status?: Feedback['status'];
    category?: Feedback['category'];
    source?: FeedbackSource;
    limit: number;
  }): Promise<Feedback[]>;
  countFeedback(status: Feedback['status']): Promise<number>;
  updateFeedback(
    id: string,
    patch: Partial<Pick<Feedback, 'status' | 'note' | 'resolvedAt' | 'regression' | 'fixedIn'>>,
  ): Promise<void>;
  /**
   * Atomically: skip a repeated event id, enforce the per-user event limit, then add the event to
   * the feedback with the same fingerprint (reopening a resolved one) or create `row`.
   */
  recordFeedback(input: {
    row: Feedback;
    event: FeedbackEvent;
    limit: { sources: FeedbackSource[]; since: number; max: number };
  }): Promise<FeedbackRecordResult>;
  /** Totals over every event of each feedback; feedback without events is absent. */
  feedbackStats(ids: string[]): Promise<Map<string, FeedbackStats>>;
  /** Newest first. */
  listFeedbackEvents(feedbackId: string, limit: number): Promise<FeedbackEvent[]>;
  /** Marks a hub-detected event recovered; returns its feedback id, or undefined if there is none. */
  markFeedbackEventRecovered(eventId: string): Promise<string | undefined>;

  /** Counts one MCP session of `kind` on the UTC `day` (YYYY-MM-DD), design 11.4. */
  bumpAuthSeen(day: string, kind: string): Promise<void>;
  /** Session counts per kind from `sinceDay` (inclusive, YYYY-MM-DD) on. */
  authSeenSince(sinceDay: string): Promise<Record<string, number>>;

  close(): Promise<void>;
}

export type HubEvent =
  | { type: 'message.created'; roomId: string; message: Message }
  | { type: 'participant.updated'; roomId: string; participantId: string };

/** Event broadcast port. v1 is in-process; Redis pub/sub later. */
export interface EventBus {
  publish(event: HubEvent): void;
  subscribe(handler: (event: HubEvent) => void): () => void;
}

/** Authentication port. v1: host invite token; M3: GitLab-backed personal tokens. */
export interface AuthProvider {
  /** `bearerToken` is undefined when the request carried no `Authorization: Bearer` header. */
  authenticate(bearerToken: string | undefined): Promise<Principal | undefined>;
}

export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

export type FeedbackRecordResult =
  | { status: 'limited' }
  | { status: 'duplicate'; feedbackId: string; eventId: string }
  | { status: 'created' | 'aggregated' | 'reopened'; feedbackId: string; eventId: string };

export interface FeedbackStats {
  occurrences: number;
  roomCount: number;
  memberCount: number;
  lastSeenAt: number;
  sources: FeedbackSource[];
}
