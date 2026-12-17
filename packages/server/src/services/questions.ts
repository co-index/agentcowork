import { BROADCAST, isWebSeat, targets, type Message, type Participant } from '../domain/models.js';
import type { Repository, Reply } from './ports.js';

const PAGE_SIZE = 1000;

export interface PendingQuestion {
  message: Message;
  /** Mention targets (participant id, role or handle) that have not fully replied yet. */
  waitingOn: string[];
  /**
   * Agent members that still owe a reply. A role target is owed by each of its agent members
   * (two frontend repos both answer); a handle or id target only by that member (design 8.6).
   */
  owedBy: string[];
  /**
   * Targets among waitingOn that no agent in the room matches (e.g. product, or a Web seat):
   * a human answers them on the Web, possibly hours later (design 9.2 "waiting for a human").
   */
  waitingOnHumans: string[];
}

/**
 * Unanswered questions (design 9.2), derived from the message log: a kind=question message owes
 * one reply per mention target, and a target has replied once a participant matching it posts a
 * message with reply_to_seq pointing at the question, or citing it as "seq N" in the text (one
 * message often answers several questions). A human reply resolves the whole question, and so
 * does a reply_to_seq reply from the asker (withdrawn) or the host (closed).
 */
export class Questions {
  constructor(private readonly repo: Repository) {}

  async pending(roomId: string): Promise<PendingQuestion[]> {
    const questions = await this.repo.listQuestions(roomId);
    if (questions.length === 0) return [];
    const [threads, members, room] = await Promise.all([
      this.threads(roomId, questions),
      this.repo.listParticipants(roomId),
      this.repo.findRoom(roomId),
    ]);
    const byId = new Map(members.map((m) => [m.id, m]));
    // A target whose agent is merely offline is waiting for that agent, not for a human.
    const agents = members.filter((m) => m.status !== 'left' && !isWebSeat(m));
    const isHuman = (target: string) => !agents.some((p) => targets(target, p));
    const out: PendingQuestion[] = [];
    for (const question of questions) {
      const thread = threads.get(question.seq) ?? [];
      if (thread.some((r) => r.senderType === 'human')) continue;
      // The host counts as of the reply, so a host transfer neither reopens a closed question nor
      // lets the new host's older replies close one. Messages stored before the room recorded
      // the host fall back to the current host.
      const closed = thread.some(
        (r) =>
          r.replyToSeq === question.seq &&
          r.participantId !== null &&
          (r.participantId === question.participantId ||
            r.participantId === (r.hostAtPost ?? room?.hostParticipantId)),
      );
      if (closed) continue;
      const asker = question.participantId ? byId.get(question.participantId) : undefined;
      const repliers = thread
        .filter((r) => r.participantId)
        .map((r) => byId.get(r.participantId!))
        .filter((p): p is Participant => p !== undefined);
      const replied = new Set(repliers.map((p) => p.id));
      const waitingOn: string[] = [];
      const owedBy = new Set<string>();
      for (const target of new Set(question.mentions)) {
        if (target === BROADCAST || target === asker?.id) continue;
        // The asker never owes its own question; asking its own role means the other members.
        // Once someone the question addressed has answered it, members who joined afterwards
        // (a second repo of that role, a member back under a new identity) do not owe it again.
        const answered = repliers.some((p) => targets(target, p));
        const addressed = agents.filter(
          (p) =>
            p.id !== asker?.id &&
            targets(target, p) &&
            !(answered && p.joinedAt > question.createdAt),
        );
        if (addressed.length === 0) {
          if (asker && targets(target, asker)) continue;
          // No agent: a human answers on the Web (or a member of that role who joins later).
          if (!answered) waitingOn.push(target);
          continue;
        }
        const missing = addressed.filter((p) => !replied.has(p.id));
        if (missing.length === 0) continue;
        waitingOn.push(target);
        for (const p of missing) owedBy.add(p.id);
      }
      if (waitingOn.length > 0)
        out.push({
          message: question,
          waitingOn,
          owedBy: [...owedBy],
          waitingOnHumans: waitingOn.filter(isHuman),
        });
    }
    return out;
  }

  /**
   * For each question, the later messages that answer it: they set reply_to_seq to it or cite it
   * as "seq N". Pages through the room's candidate replies and parses every message once.
   */
  private async threads(roomId: string, questions: Message[]): Promise<Map<number, Reply[]>> {
    const threads = new Map<number, Reply[]>();
    const open = new Set(questions.map((q) => q.seq));
    let after = questions[0]!.seq;
    for (;;) {
      const page = await this.repo.listReplies(roomId, after, PAGE_SIZE);
      for (const r of page) {
        const answered = new Set<number>();
        if (r.replyToSeq !== null) answered.add(r.replyToSeq);
        for (const seq of citedSeqs(r)) answered.add(seq);
        for (const seq of answered) {
          if (seq >= r.seq || !open.has(seq)) continue;
          const list = threads.get(seq);
          if (list) list.push(r);
          else threads.set(seq, [r]);
        }
      }
      if (page.length < PAGE_SIZE) return threads;
      after = page[page.length - 1]!.seq;
    }
  }

  /** Pending questions that only a human can answer (at least one target has no agent). */
  async waitingOnHumans(roomId: string): Promise<PendingQuestion[]> {
    return (await this.pending(roomId)).filter((q) => q.waitingOnHumans.length > 0);
  }

  /** Pending questions that `participant` still owes an answer to (by id, role or handle). */
  async owedBy(participant: Participant): Promise<Message[]> {
    return (await this.pending(participant.roomId))
      .filter((q) => owes(q, participant))
      .map((q) => q.message);
  }
}

export function owes(question: PendingQuestion, participant: Participant): boolean {
  if (question.owedBy.includes(participant.id)) return true;
  // Offline or Web-seat members are not in owedBy until they are counted agents again; a
  // member of a role nobody else covers still owes a question to that role (handed over on join).
  return (
    !question.owedBy.length &&
    question.waitingOn.some((t) => targets(t, participant)) &&
    participant.status !== 'left'
  );
}

/** The seqs the message text cites as "seq N" (not "#N", which agents use for list items). */
function citedSeqs(message: Message): number[] {
  return [...message.content.matchAll(/\bseq\s*(\d+)/gi)].map((m) => Number(m[1]));
}
