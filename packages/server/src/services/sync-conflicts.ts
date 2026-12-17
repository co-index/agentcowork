import { AppError } from '../domain/errors.js';
import { BROADCAST, type ReplyToken } from '../domain/models.js';
import { logEvent } from '../infra/log.js';
import { REPLY_TOKEN_TTL_MS } from './reply-tokens.js';
import type { Clock } from './ports.js';
import { seatHash } from './presence.js';

/** A streak older than this is not "in a row" any more (matches the automatic detector). */
const STREAK_WINDOW_MS = 10 * 60 * 1000;
const MAX_TRACKED = 2000;
const MAX_DELAY_MS = 8_000;

export type SyncConflictCode = 'STALE_CONTEXT' | 'TOKEN_INVALID' | 'INVALID_ARGUMENT';

/** What a rejected post ran into; counts only, never content. */
export interface SyncConflictFacts {
  code: SyncConflictCode;
  /** Messages from others in missed_messages that are not plain notices. */
  missedCount: number;
  /** Distinct other members among them. */
  senders: number;
  /** Room-wide notices among them (stage changes, pauses): new context, but from no member. */
  broadcasts?: number;
  /** How long ago the presented reply_token was issued; null when it was unknown or invalid. */
  tokenAgeMs: number | null;
}

interface Streak {
  count: number;
  at: number;
  last: SyncConflictFacts;
}

/**
 * Consecutive strict-sync failures per member (design 8.2 item 5): from the second one on, the
 * error suggests a short jittered pause before posting again, so a slow agent does not keep
 * racing a busy discussion. A successful post ends the streak.
 */
export class SyncConflicts {
  private readonly streaks = new Map<string, Streak>();

  constructor(
    private readonly clock: Clock,
    private readonly random: () => number = Math.random,
  ) {}

  /** Records one failure; returns the fields added to the error data. */
  record(
    participantId: string,
    facts: SyncConflictFacts,
  ): { conflicts_in_row: number; missed_count: number; retry_after_ms?: number } {
    const now = this.clock.now();
    const old = this.streaks.get(participantId);
    const count = old && now - old.at <= STREAK_WINDOW_MS ? old.count + 1 : 1;
    this.streaks.delete(participantId);
    this.streaks.set(participantId, { count, at: now, last: facts });
    if (this.streaks.size > MAX_TRACKED) {
      this.streaks.delete(this.streaks.keys().next().value!);
    }
    const base = count >= 2 ? Math.min(MAX_DELAY_MS, 1000 * 2 ** (count - 2)) : 0;
    // ±25% so members colliding with each other do not retry in lockstep.
    const retry = base ? Math.round(base * (0.75 + this.random() * 0.5)) : 0;
    logEvent('sync_conflict', {
      seat: seatHash(participantId),
      code: facts.code,
      in_row: count,
      missed: facts.missedCount,
      senders: facts.senders,
      ...(facts.broadcasts ? { broadcasts: facts.broadcasts } : {}),
      ...(facts.tokenAgeMs !== null && { token_age_ms: facts.tokenAgeMs }),
    });
    return {
      conflicts_in_row: count,
      missed_count: facts.missedCount,
      ...(retry ? { retry_after_ms: Math.min(MAX_DELAY_MS, retry) } : {}),
    };
  }

  /**
   * Counts a sync error built by MessageReader.syncError and returns it with the streak fields and,
   * from the second failure in a row, advice to recheck and pause. Counts only, never content.
   */
  annotate(
    err: AppError,
    code: SyncConflictCode,
    participantId: string,
    token?: ReplyToken,
  ): AppError {
    // Plain notices (joins, board updates) never make a post stale; broadcast notices such as a
    // stage change do (MessageReader.hasNewContext), so they count as missed context too.
    const missed = (
      (err.data.missed_messages ?? []) as {
        sender_type: string;
        participant_id: string | null;
        sender: string;
        mentions?: string[];
      }[]
    ).filter((m) => m.sender_type !== 'system' || (m.mentions ?? []).includes(BROADCAST));
    const fromMembers = missed.filter((m) => m.sender_type !== 'system');
    const streak = this.record(participantId, {
      code,
      missedCount: missed.length,
      senders: new Set(fromMembers.map((m) => m.participant_id ?? m.sender)).size,
      broadcasts: missed.length - fromMembers.length,
      tokenAgeMs: token
        ? Math.max(0, this.clock.now() - (token.expiresAt - REPLY_TOKEN_TTL_MS))
        : null,
    });
    const advice = streak.retry_after_ms
      ? ` ${streak.conflicts_in_row} conflicts in a row: read missed_messages, decide whether your post is still needed, ` +
        `then wait retry_after_ms (${streak.retry_after_ms} ms) before posting with the new sync.`
      : '';
    return new AppError(err.code, `${err.message}${advice}`, { ...err.data, ...streak });
  }

  succeeded(participantId: string): void {
    this.streaks.delete(participantId);
  }

  /** The latest failure of the current streak, for the automatic feedback detail. */
  last(participantId: string): (SyncConflictFacts & { inRow: number }) | undefined {
    const s = this.streaks.get(participantId);
    if (!s || this.clock.now() - s.at > STREAK_WINDOW_MS) return undefined;
    return { ...s.last, inRow: s.count };
  }

  forget(participantId: string): void {
    this.streaks.delete(participantId);
  }
}

/** A short, content-free reading of a conflict streak for the automatic feedback detail. */
export function describeConflicts(f: SyncConflictFacts & { inRow: number }): string {
  const broadcasts = f.broadcasts ?? 0;
  const notices = broadcasts ? `，其中 ${broadcasts} 条是阶段变化、暂停等房间通知` : '';
  const kind = !isFastDiscussion(f)
    ? '一直使用过期、已用过或不匹配的发言凭证，Agent 可能没有改用错误里返回的新 sync'
    : f.senders === 0
      ? `房间状态变化：发言前阶段推进、暂停或恢复（${broadcasts} 条房间通知），按新阶段重读后再发，属于严格同步的正常保护`
      : '讨论较快：发言前不断有新消息（共 ' +
        `${f.missedCount} 条，来自 ${f.senders} 位成员${notices}），属于严格同步的正常保护`;
  const age =
    f.tokenAgeMs === null ? '' : `；凭证签发后约 ${Math.round(f.tokenAgeMs / 1000)} 秒才发言`;
  return `- 最近一次：${f.code}，连续 ${f.inRow} 次${age}\n- 初步判断：${kind}`;
}

/**
 * A busy room, not a client stuck on old tokens: the post was stale because others really posted
 * (or the room changed stage). The automatic detector waits longer before reporting these.
 */
export function isFastDiscussion(f: Pick<SyncConflictFacts, 'code' | 'missedCount'>): boolean {
  return f.code === 'STALE_CONTEXT' && f.missedCount > 0;
}
