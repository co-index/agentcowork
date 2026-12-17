import type { FeedbackEventView, FeedbackView } from '@agentcowork/shared';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  distinctDetails,
  FeedbackEvents,
  FeedbackStats,
  fixedSummary,
  isAutoDetected,
  matchesSource,
  recentEvents,
  SourceBadges,
} from '../src/components/FeedbackParts';
import { Api } from '../src/lib/api';
import { FEEDBACK_STATUS_LABELS } from '../src/lib/format';

const base: FeedbackView = {
  id: 'f1',
  category: 'bug',
  title: 't',
  detail: 'd',
  tool: null,
  error_code: null,
  room: null,
  participant_id: null,
  reporter: 'x',
  client: null,
  status: 'open',
  note: null,
  created_at: '2026-12-01T00:00:00.000Z',
  resolved_at: null,
};

const ev = (id: string, at: string, extra: Partial<FeedbackEventView> = {}): FeedbackEventView => ({
  id,
  at,
  source: 'hub',
  hub_version: '0.10.0',
  room: 'REQ-1',
  room_type: 'feature',
  stage: 'discuss',
  client: null,
  tool: 'msg_wait',
  error_code: 'INTERNAL',
  recovered: true,
  ...extra,
});

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

describe('feedback source helpers', () => {
  it('old feedback without new fields renders nothing extra', () => {
    expect(html(createElement(SourceBadges, { item: base }))).toBe('');
    expect(html(createElement(FeedbackStats, { item: base }))).toBe('');
    expect(html(createElement(FeedbackEvents, { item: base }))).toBe('');
  });

  it('hub-only is a lead awaiting analysis, not a confirmed fault', () => {
    const item = { ...base, sources: ['hub' as const] };
    expect(isAutoDetected(item)).toBe(true);
    const out = html(createElement(SourceBadges, { item }));
    expect(out).toContain('Hub 自动检测');
    expect(out).toContain('待分析');
    expect(isAutoDetected({ ...base, sources: ['hub', 'agent'] })).toBe(false);
  });

  it('flags regression only while open', () => {
    const open = { ...base, sources: ['agent' as const], regression: true };
    expect(html(createElement(SourceBadges, { item: open }))).toContain('疑似回归');
    const done = { ...open, status: 'resolved' as const };
    expect(html(createElement(SourceBadges, { item: done }))).not.toContain('疑似回归');
  });

  it('client-side filter guards against servers that ignore ?source', () => {
    const a = { ...base, sources: ['agent' as const] };
    expect(matchesSource(a, '')).toBe(true);
    expect(matchesSource(a, 'agent')).toBe(true);
    expect(matchesSource(a, 'hub')).toBe(false);
    expect(matchesSource(base, 'hub')).toBe(false);
  });

  it('shows occurrence stats', () => {
    const item = {
      ...base,
      occurrences: 4,
      room_count: 2,
      member_count: 3,
      last_seen_at: '2026-12-02T00:00:00.000Z',
    };
    const out = html(createElement(FeedbackStats, { item }));
    expect(out).toContain('发生 4 次');
    expect(out).toContain('2 个房间');
    expect(out).toContain('3 个席位');
    expect(out).toContain('首次');
    expect(out).toContain('最近');
  });
});

describe('feedback events', () => {
  it('sorts newest first, caps at 10 and does not mutate', () => {
    const events = Array.from({ length: 25 }, (_, i) =>
      ev(`e${i}`, `2026-12-01T00:${String(i).padStart(2, '0')}:00.000Z`),
    );
    const copy = [...events];
    const r = recentEvents(events);
    expect(r).toHaveLength(10);
    expect(r[0]?.id).toBe('e24');
    expect(events).toEqual(copy);
    expect(recentEvents(undefined)).toEqual([]);
  });

  it('dedupes details with counts', () => {
    const events = [
      ev('1', '2026-12-01T00:00:00Z', { detail: 'a' }),
      ev('2', '2026-12-01T00:01:00Z', { detail: 'a' }),
      ev('3', '2026-12-01T00:02:00Z', { detail: 'b' }),
      ev('4', '2026-12-01T00:03:00Z'),
    ];
    expect(distinctDetails(events)).toEqual([
      { detail: 'a', count: 2 },
      { detail: 'b', count: 1 },
    ]);
  });

  it('renders timeline with selectable diagnostic id, env and recovery', () => {
    const item = {
      ...base,
      events: [
        ev('diag-123', '2026-12-01T00:00:00Z', {
          recovered: false,
          client: { name: 'cursor', mode: 'foreground' },
        }),
        ev('diag-456', '2026-12-01T00:05:00Z', { recovered: null, room: null, detail: 'boom' }),
      ],
    };
    const out = html(createElement(FeedbackEvents, { item }));
    expect(out).toContain('diag-123');
    expect(out).toContain('前台');
    expect(out).toContain('select-all');
    expect(out).toContain('未恢复');
    expect(out).toContain('恢复情况未知');
    expect(out).toContain('Hub 0.10.0');
    expect(out).toContain('msg_wait');
    expect(out).toContain('#/rooms/REQ-1');
    expect(out).toContain('不同细节');
    expect(out).toContain('boom');
  });
});

describe('Api.feedback', () => {
  it('sends source only when set', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ feedback: [], open_count: 0 }), {
        headers: { 'content-type': 'application/json' },
      });
    });
    const api = new Api('');
    await api.feedback({ status: 'all' });
    await api.feedback({ status: 'open', source: 'hub' });
    expect(urls[0]).not.toContain('source');
    expect(urls[1]).toContain('source=hub');
    vi.unstubAllGlobals();
  });
});

describe('listening evidence on events', () => {
  const event = (evidence?: object): FeedbackEventView =>
    ({
      id: 'e1',
      at: '2026-12-14T10:30:00.000Z',
      source: 'hub',
      hub_version: '0.11.0',
      room: 'r',
      room_type: null,
      stage: null,
      client: null,
      tool: null,
      error_code: null,
      recovered: null,
      ...(evidence ? { evidence } : {}),
    }) as FeedbackEventView;
  const html = (e: FeedbackEventView) =>
    renderToStaticMarkup(createElement(FeedbackEvents, { item: { ...base, events: [e] } }));

  it('shows reason, times, duration and owed questions', () => {
    const out = html(
      event({
        role: 'backend',
        reason: 'client_closed',
        last_active_at: '2026-12-14T10:00:00.000Z',
        closed_at: '2026-12-14T10:10:00.000Z',
        since: '2026-12-14T10:10:00.000Z',
        owed_seqs: [7, 9],
      }),
    );
    expect(out).toContain('会话已关闭（无法判断是谁关闭的）');
    expect(out).toContain('观察时长：20 分钟');
    expect(out).toContain('待答：#7、#9');
    expect(out).toContain('席位：backend');
    expect(out).toContain('会话关闭：');
  });

  it('maps every reason and falls back to unknown', () => {
    for (const [reason, text] of [
      ['interrupted', '监听异常中断'],
      ['not_renewed', '上次监听结束后未恢复'],
      ['offline_before_restart', '部署前已离线'],
      ['not_resumed', '重启后没有恢复'],
      ['unknown', '原因未知'],
      ['future_reason', '原因未知'],
    ]) {
      const out = html(
        event({
          role: 'a',
          reason,
          last_active_at: base.created_at,
          since: base.created_at,
          owed_seqs: [],
        }),
      );
      expect(out).toContain(text);
      expect(out).toContain('待答：无');
    }
  });

  it('renders old events without evidence and tolerates bad times', () => {
    expect(html(event())).not.toContain('未监听证据');
    const out = html(event({ role: 'a', reason: 'unknown', last_active_at: 'x', since: 'x' }));
    expect(out).toContain('未监听证据');
    expect(out).not.toContain('观察时长');
  });
});

describe('fixed state and recovery vs data impact', () => {
  const fixed: FeedbackView = {
    ...base,
    status: 'fixed',
    fixed_in: '0.15.0',
    resolved_at: '2026-12-10T00:00:00.000Z',
    last_seen_at: '2026-12-09T00:00:00.000Z',
    occurrences: 1,
  };
  const now = Date.parse('2026-12-13T12:00:00.000Z');

  it('labels the fixed status', () => {
    expect(FEEDBACK_STATUS_LABELS.fixed).toBe('已修复待验证');
  });

  it('shows the fix version and days without a new event', () => {
    expect(fixedSummary(fixed, now)).toEqual(['已修复 · v0.15.0 · 待验证', '修复后 3 天未再出现']);
    expect(fixedSummary(base, now)).toEqual([]);
    expect(html(createElement(FeedbackStats, { item: fixed }))).toContain(
      '已修复 · v0.15.0 · 待验证',
    );
  });

  it('omits the days line when the problem was seen after the fix', () => {
    const seen = { ...fixed, last_seen_at: '2026-12-11T00:00:00.000Z' };
    expect(fixedSummary(seen, now)).toEqual(['已修复 · v0.15.0 · 待验证']);
  });

  it('works without a fix version', () => {
    expect(fixedSummary({ ...fixed, fixed_in: null }, now)[0]).toBe('已修复 · 待验证');
  });

  it('flags data impact with a hint to check the rooms', () => {
    const out = html(createElement(SourceBadges, { item: { ...base, data_affected: true } }));
    expect(out).toContain('数据受影响');
    expect(out).toContain('请到相关房间核对');
    expect(html(createElement(SourceBadges, { item: base }))).not.toContain('数据受影响');
  });

  it('shows the neutral recovered badge only when every recent event recovered', () => {
    const all = {
      ...base,
      events: [ev('a', '2026-12-01T00:00:00Z'), ev('b', '2026-12-01T00:01:00Z')],
    };
    const out = html(createElement(SourceBadges, { item: all }));
    expect(out).toContain('运行已恢复');
    expect(out).toContain('不代表问题已修复');
    const mixed = {
      ...base,
      events: [
        ev('a', '2026-12-01T00:00:00Z'),
        ev('b', '2026-12-01T00:01:00Z', { recovered: null }),
      ],
    };
    expect(html(createElement(SourceBadges, { item: mixed }))).not.toContain('运行已恢复');
    expect(html(createElement(SourceBadges, { item: base }))).not.toContain('运行已恢复');
  });
});
