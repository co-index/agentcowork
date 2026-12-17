import { isWebSeat, type Participant, type Room } from '../domain/models.js';
import type { Episode, Episodes } from './incident-episode.js';
import type { PendingQuestion } from './questions.js';

const MAX_ROOMS = 500;
const MAX_REPORTED_STALLS = 1000;

interface RoomState {
  lastMessageAt: number;
  progressSince: number;
  /** When each candidate question was first seen owed by a present agent. */
  pendingSince: Map<number, number>;
  stalls: Map<number, Episode>;
}

/** Track the lifetime of the actual blocking question, not just a silent room. */
export class DiscussionStalls {
  private readonly rooms = new Map<string, RoomState>();
  private readonly reportedStalls = new Set<string>();
  constructor(
    private readonly episodes: Episodes,
    private readonly thresholdMs: number,
  ) {}

  prune(kept: Set<string>): void {
    for (const id of this.rooms.keys()) if (!kept.has(id)) this.rooms.delete(id);
  }

  async settle(roomId: string): Promise<void> {
    const rs = this.rooms.get(roomId);
    if (!rs) return;
    for (const [seq, ep] of [...rs.stalls]) {
      await this.episodes.close(ep, () => rs.stalls.delete(seq));
    }
    if (rs.stalls.size === 0) this.rooms.delete(roomId);
  }

  async check(
    room: Room,
    members: Participant[],
    pending: PendingQuestion[],
    now: number,
  ): Promise<void> {
    let rs = this.rooms.get(room.id);
    if (!rs) {
      if (this.rooms.size >= MAX_ROOMS) {
        const oldest = this.rooms.keys().next().value;
        if (oldest !== undefined) this.rooms.delete(oldest);
      }
      rs = {
        lastMessageAt: room.lastMessageAt,
        progressSince: now,
        pendingSince: new Map(),
        stalls: new Map(),
      };
      this.rooms.set(room.id, rs);
    }
    if (room.lastMessageAt !== rs.lastMessageAt) {
      rs.lastMessageAt = room.lastMessageAt;
      rs.progressSince = now;
    }
    const open = new Set(pending.map((q) => q.message.seq));
    // Questions that were answered, withdrawn or closed: the stall is over.
    for (const [seq, ep] of [...rs.stalls]) {
      if (!open.has(seq)) await this.episodes.close(ep, () => rs.stalls.delete(seq));
    }
    for (const seq of [...rs.pendingSince.keys()]) if (!open.has(seq)) rs.pendingSince.delete(seq);
    // Several agents must be present for it to be a discussion that stalled.
    const present = members.filter(isPresentAgent);
    if (present.length < 2) {
      rs.pendingSince.clear();
      return;
    }
    const presentIds = new Set(present.map((m) => m.id));
    const active = [...rs.stalls.values()].some((e) => e.eventId || e.busy);
    for (const q of [...pending].sort((a, b) => a.message.seq - b.message.seq)) {
      const seq = q.message.seq;
      const owners = q.owedBy.filter((id) => presentIds.has(id)).sort();
      if (owners.length === 0) {
        rs.pendingSince.delete(seq);
        continue;
      }
      const since = rs.pendingSince.get(seq) ?? now;
      rs.pendingSince.set(seq, since);
      const key = `${room.id}:${seq}`;
      if (active || this.reportedStalls.has(key)) continue;
      if (now - since < this.thresholdMs || now - rs.progressSince < this.thresholdMs) {
        continue;
      }
      const member = members.find((m) => m.id === owners[0]);
      if (!member) continue;
      const stalls = rs.stalls;
      await this.episodes.open(
        stalls.get(seq),
        (ep) => stalls.set(seq, ep),
        () => stalls.delete(seq),
        { kind: 'discussion_stall', member, room },
      );
      if (stalls.get(seq)?.eventId) {
        // One report per question, even if it stalls again after progress elsewhere.
        this.reportedStalls.add(key);
        if (this.reportedStalls.size > MAX_REPORTED_STALLS) {
          const first = this.reportedStalls.values().next().value;
          if (first !== undefined) this.reportedStalls.delete(first);
        }
      }
      break;
    }
  }
}

/** An agent seat that is connected: not a Web seat, not left, not merely offline. */
function isPresentAgent(m: Participant): boolean {
  return (m.status === 'online' || m.status === 'waiting') && !isWebSeat(m);
}
