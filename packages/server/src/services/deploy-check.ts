import type { Clock, Repository } from './ports.js';
import type { Lifecycle } from './lifecycle.js';
import type { WaitCoordinator } from './wait-coordinator.js';

/** A room counts as active when an agent or a human spoke this recently (design 9.3). */
export const ACTIVE_WINDOW_MS = 5 * 60_000;
/** Deploying is "safe" only after this long without an agent or human message. */
export const QUIET_WINDOW_MS = 60_000;

export interface DeployCheckResult {
  safe: boolean;
  in_flight_calls: number;
  pending_waits: number;
  active_rooms: { slug: string; title: string; last_message_at: string }[];
  online_members: number;
  draining: boolean;
}

/** Answers "is now a good moment to deploy?" without disturbing anything (design 9.3). */
export class DeployCheck {
  constructor(
    private readonly repo: Repository,
    private readonly lifecycle: Lifecycle,
    private readonly waits: WaitCoordinator,
    private readonly clock: Clock,
  ) {}

  async check(): Promise<DeployCheckResult> {
    const now = this.clock.now();
    const rooms = await this.repo.listRooms(['open', 'paused']);
    const active: DeployCheckResult['active_rooms'] = [];
    let lastSpoke = 0;
    let online = 0;
    for (const room of rooms) {
      const members = await this.repo.listParticipants(room.id);
      online += members.filter((m) => m.status === 'online' || m.status === 'waiting').length;
      // System messages also bump lastMessageAt, so it only narrows down the rooms to look at.
      if (now - room.lastMessageAt > ACTIVE_WINDOW_MS) continue;
      const recent = await this.repo.listMessages(room.id, {
        beforeSeq: (await this.repo.currentSeq(room.id)) + 1,
        limit: 50,
      });
      const last = [...recent].reverse().find((m) => m.senderType !== 'system');
      if (!last || now - last.createdAt > ACTIVE_WINDOW_MS) continue;
      lastSpoke = Math.max(lastSpoke, last.createdAt);
      active.push({
        slug: room.slug,
        title: room.title,
        last_message_at: new Date(last.createdAt).toISOString(),
      });
    }
    active.sort((a, b) => b.last_message_at.localeCompare(a.last_message_at));
    return {
      safe: this.lifecycle.inFlightCalls === 0 && now - lastSpoke > QUIET_WINDOW_MS,
      in_flight_calls: this.lifecycle.inFlightCalls,
      pending_waits: this.waits.waiterCount(),
      active_rooms: active,
      online_members: online,
      draining: this.lifecycle.draining,
    };
  }
}
