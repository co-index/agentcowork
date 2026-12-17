import { afterEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { createServices } from '../src/app.js';
import type { Clock } from '../src/services/ports.js';
import { alice, bob, closeServices, post, roomWithTwo } from './helpers.js';

let s: Services;
let now = 1_700_000_000_000;
const clock: Clock = { now: () => now };

afterEach(async () => closeServices(s));

function setup() {
  s = createServices({ dbPath: ':memory:', waitMaxSeconds: 2, heartbeatSeconds: 0 }, clock);
  return roomWithTwo(s);
}

describe('deploy check (design 9.3)', () => {
  it('is safe on an empty hub', async () => {
    s = createServices({ dbPath: ':memory:', waitMaxSeconds: 2, heartbeatSeconds: 0 }, clock);
    expect(await s.deployCheck.check()).toEqual({
      safe: true,
      in_flight_calls: 0,
      pending_waits: 0,
      active_rooms: [],
      online_members: 0,
      draining: false,
    });
  });

  it('is not safe right after an agent spoke, and lists the room as active', async () => {
    const { host } = await setup();
    await post(s, alice, host, host.sync, 'hello');
    const r = await s.deployCheck.check();
    expect(r.safe).toBe(false);
    expect(r.active_rooms).toEqual([
      { slug: 'REQ-1', title: 'Order export', last_message_at: new Date(now).toISOString() },
    ]);
    expect(r.online_members).toBe(2);
  });

  it('becomes safe after a minute but stays listed for five', async () => {
    const { host } = await setup();
    await post(s, alice, host, host.sync, 'hello');
    now += 61_000;
    let r = await s.deployCheck.check();
    expect(r.safe).toBe(true);
    expect(r.active_rooms).toHaveLength(1);
    now += 5 * 60_000;
    r = await s.deployCheck.check();
    expect(r.active_rooms).toEqual([]);
  });

  it('does not count system messages as activity', async () => {
    await setup();
    now += 6 * 60_000; // whatever the setup said is out of the window now
    await s.thread.system((await s.repo.findRoom('REQ-1'))!.id, 'notice');
    const r = await s.deployCheck.check();
    expect(r.safe).toBe(true);
    expect(r.active_rooms).toEqual([]);
  });

  it('counts a human message as activity', async () => {
    await setup();
    now += 120_000;
    await s.messages.postAsHuman(bob, 'REQ-1', {
      name: 'Pat',
      content: 'hi',
      kind: 'chat',
    });
    const r = await s.deployCheck.check();
    expect(r.safe).toBe(false);
    expect(r.active_rooms.map((x) => x.slug)).toEqual(['REQ-1']);
  });

  it('pending waits do not make it unsafe; an in-flight call does', async () => {
    const { host } = await setup();
    now += 120_000;
    const wait = s.messages.wait(alice, {
      room: 'REQ-1',
      participant_id: host.participant_id,
      after_seq: 99,
      timeout_seconds: 5,
    } as never);
    await new Promise((r) => setTimeout(r, 50));
    let r = await s.deployCheck.check();
    expect(r.pending_waits).toBe(1);
    expect(r.safe).toBe(true);
    const end = s.lifecycle.begin('call');
    r = await s.deployCheck.check();
    expect(r.in_flight_calls).toBe(1);
    expect(r.safe).toBe(false);
    end();
    s.waits.restart();
    expect((await wait).hub_restarting).toBe(true);
  });
});
