import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Members } from '../src/components/Members';
import type { RoomDetail } from '../src/lib/api';
import { approvalInfo, approvalOf } from '../src/lib/approval';
import { buildDevelopmentTask, developmentBadge } from '../src/lib/development';

type Member = RoomDetail['members'][number];

function member(over: Record<string, unknown> = {}): Member {
  return {
    participant_id: 'p_secret_id',
    role: 'backend',
    handle: 'backend',
    display_name: 'backend',
    owner: '张三',
    repo: { name: 'order-service' },
    client: { name: 'cursor' },
    last_seen_at: new Date().toISOString(),
    ready: false,
    status: 'online',
    owed_question_seqs: [],
    ...over,
  } as Member;
}

const developing = {
  development: {
    status: 'developing',
    contract_version: 2,
    updated_at: '2026-12-14T00:00:00.000Z',
  },
};
const passed = {
  development: { status: 'passed', contract_version: 2, updated_at: '2026-12-14T00:00:00.000Z' },
};
const integrate = { type: 'feature', status: 'open', stage: 'integrate' } as const;
const html = (m: Member, room: Parameters<typeof Members>[0]['room'] = integrate) =>
  renderToStaticMarkup(createElement(Members, { room, members: [m], contractVersion: 2 }));

describe('local development approval line', () => {
  it('shows each real state, with the mode when approved', () => {
    const label = (approval: unknown) => approvalInfo({ approval })?.label;
    expect(label({ state: 'required' })).toBe('待本地确认开发');
    expect(label({ state: 'waiting' })).toBe('正等待开发确认');
    expect(label({ state: 'approved', mode: 'primary' })).toContain('主会话');
    expect(label({ state: 'approved', mode: 'session' })).toContain('新会话');
    expect(label({ state: 'approved', mode: 'subagent' })).toContain('异步开发子代理');
    expect(label({ state: 'deferred' })).toBe('暂不开发');
    expect(label({ state: 'revising' })).toBe('调整方案中');
  });

  it('shows nothing for finished, unknown or missing data', () => {
    expect(approvalInfo({ approval: { state: 'finished' } })).toBeNull();
    expect(approvalInfo({ approval: { state: 'mystery' } })).toBeNull();
    expect(approvalInfo({ approval: 'approved' })).toBeNull();
    expect(approvalInfo({})).toBeNull();
    expect(approvalOf({ approval: { state: 'approved', mode: 'bogus' } })).toEqual({
      state: 'approved',
    });
  });

  it('says it is an agent relay, not a verified human, and has no approve button', () => {
    const info = approvalInfo({ approval: { state: 'waiting' } })!;
    expect(info.tip).toContain('Agent 转述');
    expect(info.tip).toContain('不是 Hub 独立核验');
    const out = html(member({ approval: { state: 'waiting' } }));
    expect(out).toContain('正等待开发确认');
    expect(out).not.toContain('<button');
  });

  it('stays apart from listening, ready and development progress', () => {
    const out = html(
      member({
        approval: { state: 'approved', mode: 'primary' },
        activity: 'listening',
        ...passed,
      }),
    );
    expect(out).toContain('已确认开发');
    expect(out).toContain('联调通过');
    expect(out).toContain('正在监听');
  });

  it('is hidden for older hubs, non-developer seats, web seats and discussion rooms', () => {
    expect(html(member())).not.toContain('开发确认');
    const a = { approval: { state: 'required' } };
    expect(html(member({ role: 'qa', handle: 'qa', ...a }))).not.toContain('本地确认');
    expect(html(member({ client: { name: 'web' }, ...a }))).not.toContain('本地确认');
    expect(html(member(a), { ...integrate, type: 'discussion' })).not.toContain('本地确认');
    expect(html(member({ approval: { state: 'finished' } }))).not.toContain('开发确认');
  });
});

describe('a new round does not show last round as developing', () => {
  it.each(['required', 'waiting', 'deferred', 'revising', 'finished'])(
    'marks reported developing as history while approval is %s',
    (state) => {
      const b = developmentBadge(member({ approval: { state }, ...developing }), integrate, 4)!;
      expect(b.label).toBe('上一轮开发中');
      expect(b.historical).toBe(true);
      expect(b.stale).toBe(true);
      expect(b.tip).toContain('v4');
    },
  );

  it('does not carry developing over into an approved but unstarted task', () => {
    expect(
      developmentBadge(
        member({ approval: { state: 'approved', started: false }, ...developing }),
        integrate,
        2,
      )?.historical,
    ).toBe(true);
  });

  it('keeps developing when approved or when the hub reports no approval', () => {
    expect(
      developmentBadge(member({ approval: { state: 'approved' }, ...developing }), integrate, 2)
        ?.label,
    ).toBe('开发中');
    expect(developmentBadge(member(developing), integrate, 2)?.label).toBe('开发中');
  });

  it('keeps real deliveries and old contract info regardless of approval', () => {
    const b = developmentBadge(
      member({ approval: { state: 'required' }, ...passed }),
      integrate,
      4,
    );
    expect(b).toMatchObject({ label: '联调通过', stale: true });
    expect(b?.historical).toBeUndefined();
    // Last round's progress folds into the approval line instead of a second badge.
    const merged = html(member({ approval: { state: 'required' }, ...developing }));
    expect(merged).toContain('需重新确认开发');
    expect(merged).toMatch(/上一轮做到契约 v\d+/);
    expect(merged).not.toContain('待本地确认开发');
    expect(merged).not.toContain('上一轮开发中');
  });

  it('keeps approval and real progress on one line', () => {
    const out = html(
      member({ approval: { state: 'approved', mode: 'primary', started: true }, ...developing }),
    );
    expect(out).toContain('已确认开发 · 主会话开发并临时代守');
    expect(out).toContain('开发中');
    expect(out).not.toContain('需重新确认开发');
  });
});

describe('copied task and approval', () => {
  const text = (m: Member) =>
    buildDevelopmentTask({ slug: 'REQ-1', type: 'feature', member: m, board: {} });

  it('repeats that pasting is not authorization and adds no credentials', () => {
    const out = text(member({ approval: { state: 'approved', mode: 'session' } }));
    expect(out).toContain('粘贴这段任务本身不算授权');
    expect(out).toContain('Agent 转述，不是授权');
    expect(out).not.toMatch(/token|approval_valid|票据|令牌：/i);
    expect(out).not.toContain('p_secret_id');
  });

  it('notes an ended round and stays silent for older hubs', () => {
    expect(text(member({ approval: { state: 'finished' } }))).toContain('需要新的确认');
    expect(text(member())).not.toContain('本端开发确认');
  });
});
