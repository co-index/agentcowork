import type { BoardSectionView, DeliveryView, PendingQuestionView } from '@agentcowork/shared';
import { describe, expect, it } from 'vitest';
import type { RoomDetail } from '../src/lib/api';
import {
  boardDocument,
  boardSides,
  documentFileName,
  keysForSide,
  sideLabel,
  TEST_VIEW,
} from '../src/lib/side-doc';

const section = (key: string, content: string): BoardSectionView => ({
  key,
  content,
  version: 2,
  updated_by: 'host',
  updated_at: '2026-12-09T02:00:00.000Z',
  based_on: { branch: 'main', commit: 'abc1234' },
});

const board = Object.fromEntries(
  [
    section('requirement', '# Login 2FA\nAdd 2FA.'),
    section('contract', 'POST /gate/prepare'),
    section('context.frontend', 'Web today'),
    section('plan.frontend', 'Web plan'),
    section('context.backend.account', 'Backend today'),
    section('plan.backend.account', 'Backend plan\n```\n# not a heading\n```'),
    section('test_plan', 'W1 login'),
  ].map((s) => [s.key, s]),
);

const member = (handle: string, role: string, owed: number[] = [], web = false) =>
  ({
    participant_id: `p_${handle}`,
    role,
    handle,
    display_name: handle,
    status: 'online',
    client: web ? { name: 'web' } : { name: 'claude-code' },
    last_seen_at: '2026-12-09T02:00:00.000Z',
    ready: false,
    owed_question_seqs: owed,
  }) as unknown as RoomDetail['members'][number];

const room = {
  slug: 'REQ-1',
  title: 'Login 2FA',
  type: 'feature',
  stage: 'integrate',
} as RoomDetail['room'];

describe('per-side board documents', () => {
  it('names sides by role and repo', () => {
    expect(sideLabel('frontend')).toBe('前端');
    expect(sideLabel('backend.account')).toBe('后端 · account');
  });

  it('lists sides from board sections and agent members, not web seats', () => {
    const sides = boardSides(Object.keys(board), [
      member('frontend', 'frontend'),
      member('qa', 'qa'),
      member('product', 'product', [], true),
    ]);
    // qa members are covered by the test view instead.
    expect(sides.map((s) => s.handle)).toEqual(['frontend', 'backend.account']);
  });

  it('shows shared sections plus only the chosen side', () => {
    expect(keysForSide(Object.keys(board), 'frontend')).toEqual([
      'requirement',
      'context.frontend',
      'contract',
      'plan.frontend',
      'test_plan',
    ]);
    expect(keysForSide(Object.keys(board), null)).toHaveLength(7);
  });

  it('builds a side document with its questions and the other plans as appendix', () => {
    const pending = [
      { seq: 70, sender: 'host', content: 'Which header?\nmore', waiting_on: ['frontend'] },
    ] as unknown as PendingQuestionView[];
    const doc = boardDocument({
      room,
      board,
      members: [member('frontend', 'frontend', [70])],
      pending,
      handle: 'frontend',
      now: new Date('2026-12-09T03:00:00Z'),
    });
    expect(doc).toContain('# Login 2FA · 前端');
    expect(doc.indexOf('## 需求')).toBeLessThan(doc.indexOf('## 本端现状'));
    expect(doc.indexOf('## 本端现状')).toBeLessThan(doc.indexOf('## 接口契约'));
    expect(doc.indexOf('## 接口契约')).toBeLessThan(doc.indexOf('## 本端方案'));
    expect(doc).toContain('### Login 2FA'); // section headings are demoted below "## 需求"
    expect(doc).not.toContain('Backend today');
    expect(doc).toContain('## 本端还欠回答的问题');
    expect(doc).toContain('- **#70** host：Which header?');
    expect(doc).toContain('## 附录：其他端方案');
    expect(doc).toContain('### 后端方案 · account');
    expect(doc).toContain('# not a heading'); // code blocks are left alone
    expect(doc).toContain('基于 main @ abc1234');
  });

  it('the whole board document has every section and no appendix', () => {
    const doc = boardDocument({ room, board, members: [], pending: [], handle: null });
    expect(doc).toContain('# Login 2FA · 完整结论板');
    expect(doc).toContain('Backend today');
    expect(doc).not.toContain('附录');
  });

  it('the test view leads with the test document and appends every side plan', () => {
    const withQa = { ...board, 'plan.qa': section('plan.qa', 'Cover W1') };
    expect(keysForSide(Object.keys(withQa), TEST_VIEW)).toEqual([
      'requirement',
      'test_plan',
      'contract',
      'plan.qa',
    ]);
    const pending = [
      { seq: 9, sender: 'host', content: 'Env?', waiting_on: ['qa'] },
    ] as unknown as PendingQuestionView[];
    const doc = boardDocument({
      room,
      board: withQa,
      members: [member('qa', 'qa', [9])],
      pending,
      handle: TEST_VIEW,
    });
    expect(doc).toContain('# Login 2FA · 测试文档');
    expect(doc.indexOf('## 测试用例与结果')).toBeLessThan(doc.indexOf('## 接口契约'));
    expect(doc).toContain('## 测试还欠回答的问题');
    expect(doc).toContain('## 附录：各端方案');
    expect(doc).toContain('### 前端方案');
    expect(doc).toContain('### 后端方案 · account');
    expect(doc).not.toContain('### 测试方案');
    expect(documentFileName('REQ-1', TEST_VIEW)).toBe('REQ-1-test-plan.md');
  });

  it('says so when the room has no test document yet', () => {
    const { ['test_plan']: _, ...noPlan } = board;
    const doc = boardDocument({ room, board: noPlan, members: [], pending: [], handle: TEST_VIEW });
    expect(doc).toContain('房间还没有测试文档');
  });

  it('makes safe file names', () => {
    expect(documentFileName('REQ-1', 'custom:plugin')).toBe('REQ-1-custom-plugin.md');
    expect(documentFileName('REQ-1', null)).toBe('REQ-1-board.md');
  });

  describe('delivery records', () => {
    const delivery = (over: Partial<DeliveryView>): DeliveryView => ({
      id: 'd_1',
      participant_id: 'p_frontend',
      display_name: 'Ann·frontend·mall-web',
      handle: 'frontend',
      role: 'frontend',
      status: 'deployed',
      branch: 'feature/refund',
      commit: 'abc1234def',
      pr_url: 'https://git.example.com/x/pr/1',
      deploy_env: 'test',
      contract_version: 2,
      contract_check: 'matches',
      differences: null,
      note: null,
      contract_stale: false,
      created_at: '2026-12-09T02:30:00.000Z',
      ...over,
    });
    const deliveries = [
      delivery({
        id: 'd_3',
        contract_check: 'differs',
        differences: 'amount is a string\nnot a number',
      }),
      delivery({
        id: 'd_2',
        status: 'implemented',
        deploy_env: null,
        pr_url: null,
        contract_version: 1,
        contract_stale: true,
      }),
      delivery({
        id: 'd_9',
        participant_id: 'p_backend.account',
        handle: 'backend.account',
        display_name: 'Bob·backend·account',
        branch: 'feature/other',
        contract_check: 'not_applicable',
      }),
    ];
    const input = { room, board, members: [], pending: [] };

    it("puts one side's records in its document, latest first, without other sides", () => {
      const doc = boardDocument({ ...input, deliveries, handle: 'frontend' });
      expect(doc).toContain('## 本端交付记录');
      expect(doc).toContain(
        '已部署 · feature/refund @ abc1234 · PR https://git.example.com/x/pr/1 · 环境 test · 契约 v2 · 有差异',
      );
      expect(doc).toContain('与契约的差异：amount is a string not a number');
      expect(doc).toContain('更早（');
      expect(doc).toContain('已实现 · feature/refund @ abc1234 · 契约 v1 · 契约已更新');
      expect(doc).not.toContain('feature/other');
    });

    it('lists every member for the whole board and the test view', () => {
      for (const handle of [null, TEST_VIEW]) {
        const doc = boardDocument({ ...input, deliveries, handle });
        expect(doc).toContain('## 各端交付记录');
        expect(doc).toContain('feature/other');
        expect(doc).toContain('不涉及契约');
      }
    });

    it('adds nothing without deliveries, and keeps the old call shape working', () => {
      expect(boardDocument({ ...input, handle: 'frontend' })).not.toContain('交付记录');
      expect(boardDocument({ ...input, deliveries: [], handle: null })).not.toContain('交付记录');
    });
  });
});
