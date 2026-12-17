import type { Room } from './models.js';

/**
 * Version of the room protocol (stages, required sections, ...). Bump it when a change would
 * leave a discussion in progress at a loss, and branch on `protocolOf(room)` so only rooms
 * created afterwards get the new behaviour (design 9.3).
 */
export const PROTOCOL_VERSION = 2;

/** The protocol a room runs on; rooms created before versions existed run on 1. */
export function protocolOf(room: Pick<Room, 'settings'>): number {
  const v = room.settings.protocol;
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : 1;
}
