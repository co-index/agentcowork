import type { RepoInfo } from '@agentcowork/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { alice, bob, closeServices, expectAppError, makeServices } from './helpers.js';

const FIRST: RepoInfo = { name: 'api', branch: 'feature/a', head_commit: 'abcdef1234' };

describe('board provenance (based_on)', () => {
  let s: Services;
  beforeEach(() => {
    s = makeServices();
  });
  afterEach(() => closeServices(s));

  function setup(repo?: RepoInfo) {
    return s.rooms.create(alice, {
      title: 'Order export',
      type: 'feature',
      slug: 'REQ-1',
      requirement: 'Export orders as CSV',
      role: 'backend',
      ...(repo ? { repo } : {}),
    });
  }

  const write = (id: string, content: string, base: number) =>
    s.board.updateByAgent(alice, {
      room: 'REQ-1',
      participant_id: id,
      key: 'contract',
      content,
      base_version: base,
    });

  const systemTexts = async () => {
    const room = (await s.repo.findRoom('REQ-1'))!;
    return (await s.repo.listMessages(room.id, { limit: 100 }))
      .filter((m) => m.senderType === 'system')
      .map((m) => m.content);
  };

  it('warns the writer which lines redaction changed, keeps the rest as written', async () => {
    const host = await setup();
    const plan = [
      '## Steps',
      '1. Reset password: open the settings page',
      '2. Edit src/forms/ResetPassword.tsx',
      'db_password: Pr0d-S3cret!',
    ].join('\n');
    const res = await s.board.updateByAgent(alice, {
      room: 'REQ-1',
      participant_id: host.participant_id,
      key: 'plan.backend',
      content: plan,
      base_version: 0,
    });
    expect(res.redacted).toEqual(['secret_value']);
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings![0]).toContain('line 4 (secret_value)');
    expect(res.warnings![0]).not.toContain('Pr0d-S3cret!');
    const stored = (await s.board.get({ room: 'REQ-1', keys: ['plan.backend'] })).sections[
      'plan.backend'
    ]!;
    expect(stored.content).toContain('1. Reset password: open the settings page');
    expect(stored.content).toContain('src/forms/ResetPassword.tsx');
    // Nothing masked: no warning at all.
    const clean = await s.board.updateByAgent(alice, {
      room: 'REQ-1',
      participant_id: host.participant_id,
      key: 'context.backend',
      content: 'Reset password: open the page',
      base_version: 0,
    });
    expect(clean.warnings).toBeUndefined();
  });

  it('records branch and commit from the participant repo and announces them', async () => {
    const host = await setup(FIRST);
    await write(host.participant_id, 'v1 text', 0);

    const view = (await s.board.get({ room: 'REQ-1', keys: ['contract'] })).sections.contract!;
    expect(view.based_on).toEqual({ branch: 'feature/a', commit: 'abcdef1234' });
    expect((await systemTexts()).at(-1)).toBe(
      'backend·api updated board section "contract" (v1, based on feature/a @ abcdef1).',
    );
  });

  it('omits based_on without repo info or for human updates', async () => {
    const host = await setup();
    await write(host.participant_id, 'v1 text', 0);
    await s.board.updateByHuman(bob, 'REQ-1', 'bob', {
      key: 'notes',
      content: 'human note',
      base_version: 0,
    });
    const { sections } = await s.board.get({ room: 'REQ-1' });
    expect(sections.contract!.based_on).toBeUndefined();
    expect(sections.notes!.based_on).toBeUndefined();
    expect((await systemTexts()).some((t) => t.includes('based on'))).toBe(false);
  });

  it('warns only when the branch differs from the previous version', async () => {
    const host = await setup(FIRST);
    await write(host.participant_id, 'v1', 0);

    // Same branch, new commit: no heads-up.
    const sameBranch = await s.rooms.join(alice, {
      room: 'REQ-1',
      role: 'backend',
      display_name: 'same',
      repo: { name: 'api', branch: 'feature/a', head_commit: '1111111222' },
    });
    await write(sameBranch.participant_id, 'v2', 1);
    const second = (await systemTexts()).at(-1)!;
    expect(second).toContain('(v2, based on feature/a @ 1111111).');
    expect(second).not.toContain('Heads-up');

    // Different branch: heads-up naming the previous version.
    const other = await s.rooms.join(alice, {
      room: 'REQ-1',
      role: 'backend',
      display_name: 'alt',
      repo: { name: 'api', branch: 'feature/b', head_commit: 'fedcba9876' },
    });
    await write(other.participant_id, 'v3', 2);
    const last = (await systemTexts()).at(-1)!;
    expect(last).toContain('(v3, based on feature/b @ fedcba9).');
    expect(last).toContain(
      'Heads-up: v2 was based on feature/a @ 1111111. If the target branch did not change on purpose, ' +
        'discuss it before building on v3; v2 stays in the board history (board_get with version: 2).',
    );
  });

  it('does not warn when another repository writes a shared section in turn', async () => {
    const host = await setup(FIRST);
    await write(host.participant_id, 'v1 from api', 0);
    const web = await s.rooms.join(alice, {
      room: 'REQ-1',
      role: 'frontend',
      repo: { name: 'web', branch: 'feat/web', head_commit: '9999999aaa' },
    });
    await write(web.participant_id, 'v2 from web', 1);
    const last = (await systemTexts()).at(-1)!;
    expect(last).toContain('(v2, based on feat/web @ 9999999).');
    expect(last).not.toContain('Heads-up');
  });

  it('board_get reads a past version and validates its arguments', async () => {
    const host = await setup(FIRST);
    await write(host.participant_id, 'first', 0);
    await write(host.participant_id, 'second', 1);

    const old = await s.board.get({ room: 'REQ-1', keys: ['contract'], version: 1 });
    expect(old.sections.contract).toMatchObject({
      content: 'first',
      version: 1,
      based_on: { branch: 'feature/a' },
    });
    await expectAppError(s.board.get({ room: 'REQ-1', version: 1 }), 'INVALID_ARGUMENT');
    await expectAppError(
      s.board.get({ room: 'REQ-1', keys: ['contract', 'requirement'], version: 1 }),
      'INVALID_ARGUMENT',
    );
    await expectAppError(
      s.board.get({ room: 'REQ-1', keys: ['contract'], version: 9 }),
      'NOT_FOUND',
    );
  });

  it('records based_on in the history with announce=false', async () => {
    const host = await setup(FIRST);
    const room = (await s.repo.findRoom('REQ-1'))!;
    const participant = (await s.repo.listParticipants(room.id)).find(
      (p) => p.id === host.participant_id,
    )!;
    await s.board.update(
      { kind: 'agent', principal: alice, participant },
      room.id,
      { key: 'contract', content: 'quiet', base_version: 0 },
      { announce: false },
    );
    const hist = await s.board.history('REQ-1', 'contract');
    expect(hist.versions[0]!.based_on?.branch).toBe('feature/a');
  });
});
