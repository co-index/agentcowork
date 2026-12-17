import type { Repository } from './ports.js';

/** Default for AGENTCOWORK_ROTATE_CHARS: roughly 40k tokens of room content (design 12.5). */
export const DEFAULT_ROTATE_CHARS = 150_000;

/**
 * Counts the content characters the hub has handed to each member since its latest room_join /
 * room_create, in memory only. Over the threshold, next_action says "rotate": the member's
 * context is filling up and a fresh one should take over (design 12.5). A hub restart forgets the
 * counts, which only delays a rotation.
 */
export class ContextMeter {
  private readonly chars = new Map<string, number>();
  /** What the latest join itself handed over: it never makes a fresh member rotate again. */
  private readonly joined = new Map<string, number>();

  /** `threshold` 0 disables the meter. */
  constructor(
    private readonly repo: Repository,
    private readonly threshold = DEFAULT_ROTATE_CHARS,
  ) {}

  /** A (re)join starts a fresh context: counting starts again from what the join returned. */
  reset(participantId: string, initialChars = 0, opts: { rotates?: boolean } = {}): void {
    // Nothing to count when the next_action can never say "rotate" (disabled, or a foreground client).
    if (this.threshold <= 0 || opts.rotates === false) {
      this.forget(participantId);
      return;
    }
    this.chars.set(participantId, initialChars);
    this.joined.set(participantId, initialChars);
  }

  /** Drops the counts of a member that left or was removed. */
  forget(participantId: string): void {
    this.chars.delete(participantId);
    this.joined.delete(participantId);
  }

  add(participantId: string, chars: number): void {
    if (this.threshold <= 0 || chars <= 0) return;
    this.chars.set(participantId, (this.chars.get(participantId) ?? 0) + chars);
  }

  total(participantId: string): number {
    return this.chars.get(participantId) ?? 0;
  }

  /**
   * Over the threshold, and at least half of it read since the join: a room with a long history
   * hands a fresh member a lot at join, and rotating it again at once would never end.
   */
  exceeded(participantId: string): boolean {
    if (this.threshold <= 0) return false;
    const total = this.total(participantId);
    return (
      total > this.threshold && total - (this.joined.get(participantId) ?? 0) >= this.threshold / 2
    );
  }

  /**
   * msg_list and board_get name only a room: charge the participants the calling MCP session
   * drives in that room.
   */
  async addForSession(
    participantIds: Iterable<string>,
    roomRef: string,
    chars: number,
  ): Promise<void> {
    if (this.threshold <= 0 || chars <= 0) return;
    const room = await this.repo.findRoom(roomRef);
    if (!room) return;
    for (const id of participantIds) {
      const p = await this.repo.findParticipant(id);
      if (p && p.roomId === room.id && p.status !== 'left') this.add(id, chars);
    }
  }
}

/** Content characters of messages or board sections as handed to an agent. */
export function contentChars(items: Iterable<{ content: string }>): number {
  let n = 0;
  for (const item of items) n += item.content.length;
  return n;
}
