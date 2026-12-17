import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, protocolOf } from '../src/domain/protocol.js';
import { alice, closeServices, makeServices } from './helpers.js';

describe('room protocol version (design 9.3)', () => {
  it('uses 2 for new rooms and falls back to 1 for rooms without a record', () => {
    expect(PROTOCOL_VERSION).toBe(2);
    expect(protocolOf({ settings: {} })).toBe(1);
    expect(protocolOf({ settings: { protocol: 'x' } })).toBe(1);
    expect(protocolOf({ settings: { protocol: 0 } })).toBe(1);
    expect(protocolOf({ settings: { protocol: 2 } })).toBe(2);
  });

  it('is recorded when a room is created', async () => {
    const s = makeServices();
    try {
      const created = await s.rooms.create(alice, { title: 'p', type: 'feature', role: 'backend' });
      const room = await s.repo.findRoom(created.room.slug);
      expect(room?.settings.protocol).toBe(PROTOCOL_VERSION);
      expect(protocolOf(room!)).toBe(PROTOCOL_VERSION);
    } finally {
      await closeServices(s);
    }
  });
});
