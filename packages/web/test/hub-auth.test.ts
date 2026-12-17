import { afterEach, describe, expect, it, vi } from 'vitest';
import { hubAuthMode } from '../src/lib/api';

const reply = (status: number, body: unknown = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => vi.unstubAllGlobals());

describe('hubAuthMode (design 11.3, 11.4)', () => {
  it('reports the mode the hub announces', async () => {
    for (const auth of ['none', 'optional'] as const) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(200, { auth })));
      expect(await hubAuthMode()).toBe(auth);
    }
  });

  it('asks for a token on 401, but not during a network failure or deployment', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(401)));
    expect(await hubAuthMode()).toBe('token');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    expect(await hubAuthMode()).toBe('unavailable');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(503)));
    expect(await hubAuthMode()).toBe('unavailable');
  });

  it('treats an older hub without /api/version as open when /api/rooms is', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(reply(404)).mockResolvedValueOnce(reply(200));
    vi.stubGlobal('fetch', fetchMock);
    expect(await hubAuthMode()).toBe('none');
  });
});
