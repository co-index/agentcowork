import type { MessageView, SyncContext } from '@agentcowork/shared';
import { AppError } from '../domain/errors.js';
import { isNotice, type Message, type Participant, type Room } from '../domain/models.js';
import type { Repository } from './ports.js';
import type { ReplyTokens } from './reply-tokens.js';
import { nameIndex, toMessageView } from './views.js';

/** Max messages handed back by one msg_wait / conflict response; the rest come next call. */
export const BATCH_LIMIT = 50;
/** Maximum content characters handed back in one batch; a single message is never truncated. */
export const DEFAULT_BATCH_MAX_CHARS = 50_000;

export const ANTIGRAVITY_WAIT_CAP_SECONDS = 150;
export const CURSOR_WAIT_CAP_SECONDS = 50;
// Leave margin for transport recovery under Claude Code's recommended 300 s tool timeout.
export const CLAUDE_CODE_WAIT_CAP_SECONDS = 120;

/** Per-tool-call timeout caps for MCP clients whose own deadline is shorter than the hub default. */
export function clientWaitCapSeconds(clientName?: string): number | undefined {
  if (clientName && /^claude(?:[-_ ]code|-cli)$/i.test(clientName.trim()))
    return CLAUDE_CODE_WAIT_CAP_SECONDS;
  // Antigravity's MCP client enforces a 3m0s (180s) context deadline even with progress notifications.
  if (clientName?.toLowerCase().startsWith('antigravity')) return ANTIGRAVITY_WAIT_CAP_SECONDS;
  // Cursor CLI's MCP client times out a request after about 60 s (measured 2026-12-11; 120 s waits
  // failed with -32001), so waits stay under it.
  if (clientName?.toLowerCase().startsWith('cursor')) return CURSOR_WAIT_CAP_SECONDS;
  return undefined;
}

export interface Batch {
  /** All messages after the cursor, own included, capped at BATCH_LIMIT. */
  messages: Message[];
  hasMore: boolean;
  /** Highest seq the caller has now seen. */
  seenSeq: number;
}

/** Reads message batches and builds the views and sync errors that carry them. */
export class MessageReader {
  constructor(
    private readonly repo: Repository,
    private readonly tokens: ReplyTokens,
    private readonly msgBatchMaxChars: number,
  ) {}

  async readAfter(roomId: string, afterSeq: number): Promise<Batch> {
    const rows = await this.repo.listMessages(roomId, { afterSeq, limit: BATCH_LIMIT + 1 });
    const messages: Message[] = [];
    let contentChars = 0;
    for (const row of rows.slice(0, BATCH_LIMIT)) {
      // Never split or truncate one message; a single unusually large message may exceed the budget.
      if (messages.length > 0 && contentChars + row.content.length > this.msgBatchMaxChars) break;
      messages.push(row);
      contentChars += row.content.length;
    }
    const hasMore = messages.length < rows.length;
    const seenSeq = messages.at(-1)?.seq ?? Math.min(afterSeq, await this.repo.currentSeq(roomId));
    return { messages, hasMore, seenSeq };
  }

  /**
   * True when anyone else has posted a non-notice message after `afterSeq`. Looks at the whole
   * range, page by page, so a run of notices cannot hide real discussion behind it.
   */
  async hasNewContext(roomId: string, afterSeq: number, selfId: string): Promise<boolean> {
    let cursor = afterSeq;
    for (;;) {
      const rows = await this.repo.listMessages(roomId, { afterSeq: cursor, limit: 200 });
      if (rows.some((m) => m.participantId !== selfId && !isNotice(m))) return true;
      if (rows.length < 200) return false;
      cursor = rows[rows.length - 1]!.seq;
    }
  }

  /** Builds a sync-failure error that carries what the caller missed plus a fresh token. */
  async syncError(
    code: 'STALE_CONTEXT' | 'TOKEN_INVALID' | 'INVALID_ARGUMENT',
    message: string,
    room: Room,
    participant: Participant,
    afterSeq: number,
  ): Promise<AppError> {
    const batch = await this.readAfter(room.id, afterSeq);
    const members = await this.repo.listParticipants(room.id);
    const missed = batch.messages.filter((m) => m.participantId !== participant.id);
    const sync: SyncContext = await this.tokens.issue(participant, batch.seenSeq);
    return new AppError(code, message, {
      missed_messages: this.views(missed, members),
      has_more: batch.hasMore,
      sync,
    });
  }

  views(messages: Message[], members: Participant[]): MessageView[] {
    const names = nameIndex(members);
    return messages.map((m) => toMessageView(m, names));
  }
}
