import {
  BROADCAST,
  isWebSeat,
  targets,
  type Message,
  type Participant,
  type Room,
} from '../domain/models.js';
import { formatDuration } from '../domain/stages.js';
import type { Access } from './access.js';
import type { Clock, Repository } from './ports.js';
import type { StageService } from './stage-service.js';
import { quoteUntrusted } from '../security/untrusted.js';
import { nameIndex } from './views.js';

/** Notes appended to a msg_post result: unanswerable mentions and questions still owed. */
export class PostNotices {
  constructor(
    private readonly repo: Repository,
    private readonly access: Access,
    private readonly stages: StageService,
    private readonly clock: Clock,
  ) {}

  /**
   * Explains mentions nobody online can answer, so the sender does not wait in vain. Targets
   * with no agent at all are for a human, who answers on the Web (design 9.2).
   */
  async offlineNotice(
    roomId: string,
    message: Message,
    selfId: string,
  ): Promise<string | undefined> {
    const wanted = message.mentions.filter((m) => m !== BROADCAST);
    if (wanted.length === 0) return undefined;
    const members = (await this.repo.listParticipants(roomId)).filter(
      (m) => m.status !== 'left' && m.id !== selfId,
    );
    const notes: string[] = [];
    const forHumans: string[] = [];
    for (const target of wanted) {
      const matching = members.filter((m) => targets(target, m));
      // A Web seat is a human reading the page: never "offline" for a question.
      if (matching.some((m) => isWebSeat(m))) continue;
      const activities = matching.map((m) => this.access.activity(m));
      const away = matching.find((m) => this.access.presence(m)?.state === 'waiting_for_user');
      if (away || activities.some((a) => a === 'listening' || a === 'working')) {
        if (away) {
          const mins = Math.max(1, Math.round((this.access.awayForMs(away) ?? 0) / 60_000));
          notes.push(
            `${quoteUntrusted(away.displayName)} is waiting for its local user (${mins} min), so it ` +
              'will answer when the user is back, not as a listening agent',
          );
        }
        continue;
      }
      if (matching.length === 0) {
        forHumans.push(target);
        continue;
      }
      const lastSeen = Math.max(...matching.map((m) => m.lastSeenAt));
      const minutes = Math.max(1, Math.round((this.clock.now() - lastSeen) / 60_000));
      notes.push(
        activities.includes('idle')
          ? `${quoteUntrusted(matching[0]!.displayName)} has not called msg_wait for ${minutes} min, so its agent has ` +
              'probably stopped listening'
          : `${quoteUntrusted(matching[0]!.displayName)} is offline (last seen ${minutes} min ago)`,
      );
    }
    const out: string[] = [];
    if (notes.length > 0) {
      out.push(
        `Heads-up: ${notes.join('; ')}. Your message is kept and will be seen when they come back. ` +
          'Continue with other topics instead of waiting, or ask a human in the room to remind ' +
          'their local user.',
      );
    }
    if (forHumans.length > 0) {
      const who = forHumans.map((t) => quoteUntrusted(t)).join(', ');
      out.push(
        message.kind === 'question'
          ? `No agent for ${who} is in the room, so a human answers this on the Web, possibly ` +
              'hours later. The question stays pending and the room will not pause for idleness ' +
              `while it waits (up to ${formatDuration(this.stages.humanWaitMs)}). Continue with ` +
              'other topics, and keep calling msg_wait; do not stop or leave.'
          : `No agent for ${who} is in the room; a human may read this on the Web. To get an ` +
              'answer that is tracked (and keeps the room open), ask it as kind "question" ' +
              'mentioning the role.',
      );
    }
    return out.length > 0 ? out.join(' ') : undefined;
  }

  /**
   * The host has been waiting for its local user for long: other members are told to settle a
   * handover with it or a human, never to take over on their own (design 9.1.1).
   */
  hostAwayHint(room: Room, members: Participant[], selfId: string): string | undefined {
    const host = members.find((m) => m.id === room.hostParticipantId);
    if (!host || host.id === selfId || host.status === 'left') return undefined;
    const presence = this.access.presence(host);
    if (presence?.state !== 'waiting_for_user' || !presence.overdue) return undefined;
    const mins = Math.round((this.access.awayForMs(host) ?? 0) / 60_000);
    return (
      `The host ${quoteUntrusted(host.displayName)} has been waiting for its local user for ${mins} ` +
      'min. If the room is blocked on the host, negotiate a handover with it or ask a human to ' +
      'change the host on the Web; do not take over on your own.'
    );
  }

  /** Reminds an agent of questions it still owes, so answers get linked to them (design 9.2). */
  async owedNotice(participant: Participant, owed: Message[]): Promise<string | undefined> {
    if (owed.length === 0) return undefined;
    const members = nameIndex(await this.repo.listParticipants(participant.roomId));
    const list = owed
      .slice(0, 5)
      .map(
        (q) =>
          `seq ${q.seq} (from ${quoteUntrusted(q.participantId ? (members.get(q.participantId) ?? 'a member') : (q.senderName ?? 'a human'))})`,
      )
      .join(', ');
    return (
      `Reminder: you still owe answers to question ${list}${owed.length > 5 ? ' and more' : ''}. ` +
      'Answer each with reply_to_seq set to its seq, or write "seq N" in your answer.'
    );
  }
}
