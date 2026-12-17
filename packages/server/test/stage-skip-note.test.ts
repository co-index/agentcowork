import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { alice, closeServices, expectAppError, makeServices, roomWithTwo } from './helpers.js';

// A human may skip the test document (design 8.3); the thread says so, so agents do not report it.
describe('human skipping the test document', () => {
  let s: Services;
  beforeEach(() => {
    s = makeServices();
  });
  afterEach(() => closeServices(s));

  const lastSystem = async () => {
    const page = await s.messages.list({ room: 'REQ-1', after_seq: 0, limit: 200 });
    return page.messages.filter((m) => m.sender_type === 'system').at(-1)!.content;
  };

  it('notes the confirmed skip in the stage change message', async () => {
    await roomWithTwo(s);
    await expectAppError(
      s.stages.setByHuman(alice, 'REQ-1', 'Ann', 'integrate'),
      'BOARD_INCOMPLETE',
    );
    await s.stages.setByHuman(alice, 'REQ-1', 'Ann', 'integrate', { allowIncomplete: true });
    const text = await lastSystem();
    expect(text).toContain('Stage changed: briefing → integrate.');
    expect(text).toContain('A human confirmed moving on without the test document');
    expect(text).toContain('not a Hub bug');
  });

  it('adds no note when nothing was skipped', async () => {
    await roomWithTwo(s);
    // Before the verification stage the test document is not required yet.
    await s.stages.setByHuman(alice, 'REQ-1', 'Ann', 'research', { allowIncomplete: true });
    expect(await lastSystem()).not.toContain('without the test document');
  });
});
