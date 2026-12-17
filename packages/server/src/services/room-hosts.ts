import { AppError } from '../domain/errors.js';
import { actorLabel, handleOf, type Actor, type Participant, type Room } from '../domain/models.js';
import type { Access } from './access.js';
import type { EventBus, Repository } from './ports.js';
import type { Thread } from './thread.js';

/** Host role changes and the host bookkeeping around leaving and returning (design 8.7). */
export class RoomHosts {
  constructor(
    private readonly repo: Repository,
    private readonly bus: EventBus,
    private readonly access: Access,
    private readonly thread: Thread,
  ) {}

  async transferHost(actor: Actor, stale: Room, to: string, reason?: string) {
    return this.thread.lock(stale.id, async () => {
      const room = (await this.repo.findRoom(stale.id)) ?? stale;
      if (room.status === 'closed' || room.status === 'archived') {
        throw new AppError('ROOM_CLOSED', `Room is ${room.status}`);
      }
      const members = await this.repo.listParticipants(room.id);
      const target = members.find(
        (m) => m.status !== 'left' && (m.id === to || handleOf(m) === to),
      );
      if (!target) {
        throw new AppError(
          'NOT_FOUND',
          `No member "${to}" in this room; use a participant_id or handle from members.`,
        );
      }
      const current = members.find((m) => m.id === room.hostParticipantId);
      if (current?.id === target.id) {
        return { host: hostView(target), previous: current.id };
      }
      if (actor.kind === 'agent' && actor.participant.id !== current?.id) {
        const away =
          !current ||
          current.status === 'left' ||
          current.status === 'offline' ||
          (this.access.activity(current) === 'idle' &&
            this.access.presence(current)?.state !== 'waiting_for_user');
        if (!away) {
          const waiting = this.access.presence(current)?.state === 'waiting_for_user';
          throw new AppError(
            'FORBIDDEN',
            `${current.displayName} is the host and ${waiting ? 'is waiting for its local user, not gone' : 'still active'}. Ask them to hand over with ` +
              'host_transfer, or ask a human to change the host on the Web.',
          );
        }
        if (target.id !== actor.participant.id) {
          throw new AppError(
            'FORBIDDEN',
            'The host is away, so you may take over yourself (to = your participant_id), but not ' +
              'appoint someone else; a human can on the Web.',
          );
        }
        if (!reason) {
          throw new AppError('INVALID_ARGUMENT', 'Taking over from an absent host needs a reason.');
        }
      }
      await this.setHostLocked(room, target, current, actor, reason);
      return { host: hostView(target), previous: current?.id ?? null };
    });
  }

  /** Call under the room lock. `next` null leaves the room without a host. */
  private async setHostLocked(
    room: Room,
    next: Participant | null,
    previous: Participant | undefined,
    actor: Actor,
    reason?: string,
  ): Promise<void> {
    const settings = { ...room.settings } as Record<string, unknown>;
    if (next) delete settings.formerHost;
    await this.repo.updateRoom(room.id, { hostParticipantId: next?.id ?? null, settings });
    room.hostParticipantId = next?.id ?? null;
    room.settings = settings;
    const why = reason ? `\n\nReason: ${reason}` : '';
    const from = previous ? ` (was ${previous.displayName})` : '';
    const text = next
      ? `Host is now ${next.displayName}${from}, set by ${actorLabel(actor)}.${why}\n\n` +
        `${next.displayName}: you now move stages with stage_set when the room is ready, keep ` +
        '"decisions" and test_plan up to date, and close questions that no longer need an answer.'
      : `The room has no host now${from}.${why} Any agent member may take over with host_transfer ` +
        '(to = itself, with a reason), or a human can choose a host on the Web.';
    await this.thread.systemLocked(room.id, text, { broadcast: true });
    if (next)
      this.bus.publish({ type: 'participant.updated', roomId: room.id, participantId: next.id });
  }

  /**
   * The room loses its host when the host leaves or is removed (design 8.7). A host that left on
   * its own gets the role back if it returns before anyone took over (e.g. it left during a pause);
   * one removed by a human does not.
   */
  async dropHostIfGone(roomId: string, gone: Participant, actor: Actor): Promise<void> {
    await this.thread.lock(roomId, () => this.dropHostIfGoneLocked(roomId, gone, actor));
  }

  /** Call under the room lock; does nothing when `gone` is back in the room by now. */
  async dropHostIfGoneLocked(roomId: string, gone: Participant, actor: Actor): Promise<void> {
    const room = await this.repo.findRoom(roomId);
    if (!room || room.hostParticipantId !== gone.id) return;
    const current = await this.repo.findParticipant(gone.id);
    if (current && current.status !== 'left') return;
    const settings = { ...room.settings } as Record<string, unknown>;
    if (actor.kind === 'agent') settings.formerHost = gone.id;
    else delete settings.formerHost;
    await this.repo.updateRoom(room.id, { settings });
    room.settings = settings;
    if (room.status === 'closed' || room.status === 'archived' || room.stage === 'done') {
      await this.repo.updateRoom(room.id, { hostParticipantId: null });
      return;
    }
    await this.setHostLocked(room, null, gone, actor);
  }

  /** Gives a returning host its role back while the room still has none (see dropHostIfGone). */
  async restoreFormerHost(roomId: string, p: Participant): Promise<void> {
    await this.thread.lock(roomId, () => this.restoreFormerHostLocked(roomId, p));
  }

  /** Call under the room lock. */
  async restoreFormerHostLocked(roomId: string, p: Participant): Promise<void> {
    const room = await this.repo.findRoom(roomId);
    if (!room || room.hostParticipantId || room.settings.formerHost !== p.id) return;
    await this.setHostLocked(
      room,
      p,
      undefined,
      {
        kind: 'agent',
        principal: { userId: p.userId, name: p.displayName, scope: 'personal' },
        participant: p,
      },
      'the host came back before anyone took over',
    );
  }
}

function hostView(p: Participant) {
  return { participant_id: p.id, display_name: p.displayName };
}
