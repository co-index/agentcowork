import type { DevelopmentProgress } from '../domain/development.js';
import { BROADCAST, type Message, type NewMessage, type Participant } from '../domain/models.js';
import { redact } from '../security/redact.js';
import { newId } from './ids.js';
import { KeyedMutex } from './keyed-mutex.js';
import type { Clock, EventBus, Repository } from './ports.js';

export type ThreadEntry = Omit<NewMessage, 'id' | 'createdAt'>;

/**
 * The only way messages enter a room. Every append happens under the room lock, so a
 * strict-sync check done under the same lock cannot be overtaken by a concurrent append.
 */
export class Thread {
  private readonly mutex = new KeyedMutex();

  constructor(
    private readonly repo: Repository,
    private readonly bus: EventBus,
    private readonly clock: Clock,
  ) {}

  lock<T>(roomId: string, fn: () => Promise<T>): Promise<T> {
    return this.mutex.run(roomId, fn);
  }

  /**
   * Caller must hold the room lock. `development` is the sender's new progress, saved together
   * with the message (design 8.8).
   */
  async appendLocked(
    entry: ThreadEntry,
    development?: DevelopmentProgress,
    approval?: Participant['approval'],
  ): Promise<Message> {
    const message = await this.repo.appendMessage(
      {
        ...entry,
        // Last line of defence: nothing reaches storage unredacted, whichever service wrote it.
        content: redact(entry.content).text,
        id: newId('m'),
        createdAt: this.clock.now(),
      },
      development,
      approval,
    );
    this.bus.publish({ type: 'message.created', roomId: message.roomId, message });
    if ((development || approval) && message.participantId)
      this.announceMember(message.roomId, message.participantId);
    return message;
  }

  /** Tells the Web that a member's data (progress) changed. */
  announceMember(roomId: string, participantId: string): void {
    this.bus.publish({ type: 'participant.updated', roomId, participantId });
  }

  append(entry: ThreadEntry): Promise<Message> {
    return this.lock(entry.roomId, () => this.appendLocked(entry));
  }

  /** Hub-authored message. `broadcast` mentions "@all" so it also wakes only_when_mentioned waiters. */
  system(
    roomId: string,
    content: string,
    opts: { broadcast?: boolean; mentions?: string[] } = {},
  ): Promise<Message> {
    return this.lock(roomId, () => this.systemLocked(roomId, content, opts));
  }

  /** Caller must hold the room lock. */
  /** `mentions` addresses a notice to specific participants, which wakes only them. */
  systemLocked(
    roomId: string,
    content: string,
    opts: { broadcast?: boolean; mentions?: string[] } = {},
  ) {
    return this.appendLocked({
      roomId,
      senderType: 'system',
      participantId: null,
      userId: null,
      senderName: null,
      senderRole: null,
      kind: 'system',
      content,
      mentions: opts.broadcast ? [BROADCAST] : (opts.mentions ?? []),
      replyToSeq: null,
      evidence: [],
      ready: false,
    });
  }
}
