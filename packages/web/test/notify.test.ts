import { describe, expect, it } from 'vitest';
import type { RoomDetail } from '../src/lib/api';
import { roomAlerts, stallAlerts, stalledMembers } from '../src/lib/notify';

const detail = (over: {
  status?: string;
  stage?: string;
  pause_reason?: string | null;
  questions?: { seq: number; humans: string[] }[];
}): RoomDetail =>
  ({
    room: {
      slug: 'REQ-1',
      title: '退款',
      status: over.status ?? 'open',
      stage: over.stage ?? 'discuss',
    },
    pause_reason: over.pause_reason ?? null,
    pending_questions: (over.questions ?? []).map((q) => ({
      seq: q.seq,
      sender: '张三·backend·order',
      content: '金额用分还是元？',
      waiting_on_humans: q.humans,
    })),
  }) as unknown as RoomDetail;

describe('roomAlerts', () => {
  it('says nothing on the first load', () => {
    expect(roomAlerts(null, detail({ questions: [{ seq: 3, humans: ['product'] }] }))).toEqual([]);
  });

  it('alerts a new question waiting on humans, once', () => {
    const before = detail({});
    const after = detail({ questions: [{ seq: 3, humans: ['product'] }] });
    const alerts = roomAlerts(before, after);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.title).toContain('有问题在等人回答');
    expect(alerts[0]!.body).toContain('金额用分还是元');
    expect(roomAlerts(after, after)).toEqual([]);
  });

  it('ignores questions only agents owe', () => {
    expect(roomAlerts(detail({}), detail({ questions: [{ seq: 4, humans: [] }] }))).toEqual([]);
  });

  it('alerts a pause and a stage change', () => {
    const paused = roomAlerts(detail({}), detail({ status: 'paused', pause_reason: '消息到上限' }));
    expect(paused.map((a) => a.title)).toEqual(['房间已暂停 · REQ-1']);
    expect(paused[0]!.body).toContain('消息到上限');
    const done = roomAlerts(detail({ stage: 'integrate' }), detail({ stage: 'done' }));
    expect(done.map((a) => a.title)).toEqual(['房间已完成 · REQ-1']);
  });
});

describe('stalled members', () => {
  const now = Date.parse('2026-12-10T10:00:00Z');
  const minutesAgo = (n: number) => new Date(now - n * 60_000).toISOString();
  const FEATURE = [
    'briefing',
    'research',
    'discuss',
    'propose',
    'align',
    'finalize',
    'integrate',
    'done',
  ];
  const room = (stage: string, members: object[], status = 'open') =>
    ({
      room: { slug: 'REQ-1', title: '退款', status, stage },
      stages: FEATURE,
      members: members.map((m, i) => ({
        participant_id: `p${i}`,
        display_name: `riven·backend·order`,
        owner: 'riven',
        role: 'backend',
        status: 'online',
        client: { name: 'antigravity' },
        ...m,
      })),
    }) as unknown as RoomDetail;

  it('does not alert on an announced wait for the local user', () => {
    expect(
      stalledMembers(
        room('discuss', [
          {
            activity: 'idle',
            last_seen_at: minutesAgo(20),
            presence: { state: 'waiting_for_user', since: minutesAgo(20) },
          },
        ]),
        now,
      ),
    ).toEqual([]);
  });

  it('counts an idle or offline agent seat after ten minutes, before the plan is final', () => {
    const d = room('discuss', [
      { activity: 'idle', last_seen_at: minutesAgo(12) },
      { status: 'offline', last_seen_at: minutesAgo(30) },
      { activity: 'idle', last_seen_at: minutesAgo(5) },
      { activity: 'listening', last_seen_at: minutesAgo(60) },
      { status: 'left', last_seen_at: minutesAgo(60) },
      { client: { name: 'web' }, status: 'offline', last_seen_at: minutesAgo(60) },
    ]);
    expect(stalledMembers(d, now).map((m) => m.participant_id)).toEqual(['p0', 'p1']);
    expect(
      stalledMembers(room('finalize', [{ activity: 'idle', last_seen_at: minutesAgo(20) }]), now),
    ).toHaveLength(1);
  });

  it('lets members go after finalize, and in a paused room', () => {
    const idle = [{ activity: 'idle', last_seen_at: minutesAgo(20) }];
    expect(stalledMembers(room('integrate', idle), now)).toEqual([]);
    expect(stalledMembers(room('discuss', idle, 'paused'), now)).toEqual([]);
  });

  it('announces each stall once, and again after the member came back and stalled again', () => {
    const sent = new Set<string>();
    const first = room('align', [{ activity: 'idle', last_seen_at: minutesAgo(15) }]);
    const alerts = stallAlerts(first, sent, now);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.title).toBe('成员停止监听 · REQ-1');
    expect(alerts[0]!.body).toContain('继续房间 REQ-1');
    expect(stallAlerts(first, sent, now)).toEqual([]);
    const again = room('align', [{ activity: 'idle', last_seen_at: minutesAgo(11) }]);
    expect(stallAlerts(again, sent, now + 60_000)).toHaveLength(1);
  });
});
