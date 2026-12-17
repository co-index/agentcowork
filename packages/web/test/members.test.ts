import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { presenceInfo } from '../src/lib/presence';
import { Members } from '../src/components/Members';
import type { RoomDetail } from '../src/lib/api';

type Member = RoomDetail['members'][number];
type Room = Pick<RoomDetail['room'], 'status' | 'stage'>;

function render(member: Partial<Member>, room: Room = { status: 'open', stage: 'discuss' }) {
  return renderToStaticMarkup(
    createElement(Members, {
      room,
      members: [
        {
          participant_id: 'p1',
          role: 'backend',
          handle: 'backend',
          display_name: 'backend',
          owner: null,
          repo: null,
          client: { name: 'cursor' },
          last_seen_at: new Date().toISOString(),
          ready: false,
          status: 'online',
          owed_question_seqs: [7],
          ...member,
        },
      ],
    }),
  );
}

describe('pending replies in the member list', () => {
  it.each(['working', 'listening', undefined] as const)(
    'shows a neutral count for activity %s',
    (activity) => {
      const html = render({ activity });
      expect(html).toContain('1 个待回复');
      expect(html).not.toContain('需提醒');
      expect(html).not.toContain('text-orange');
    },
  );

  it('only highlights outstanding replies for idle or offline agents', () => {
    expect(render({ activity: 'idle', owed_question_seqs: [7, 8] })).toContain(
      '2 个待回复，需提醒',
    );
    expect(render({ status: 'offline' })).toContain('1 个待回复，需提醒');
    expect(render({ activity: 'idle', owed_question_seqs: [] })).not.toContain('待回复');
    expect(render({ client: { name: 'web' } })).not.toContain('待回复');
    expect(render({ status: 'left' })).not.toContain('待回复');
  });

  it('does not prompt a nudge when the discussion has stopped', () => {
    for (const room of [
      { status: 'paused', stage: 'discuss' },
      { status: 'closed', stage: 'discuss' },
      { status: 'open', stage: 'done' },
    ] as const) {
      expect(render({ status: 'offline' }, room)).not.toContain('需提醒');
    }
  });
});

describe('listening presence (design 9.1.1)', () => {
  const now = Date.now();
  const ago = (min: number) => new Date(now - min * 60_000).toISOString();
  const withPresence = (presence: object, extra: Partial<Member> = {}) =>
    render({ presence, ...extra } as Partial<Member>);

  it('distinguishes short gaps from delayed recovery without rounding up to one minute', () => {
    const presence = { state: 'renewing', since: ago(0), last_wait_at: ago(0) } as const;
    const at = (ms: number) =>
      presenceInfo(
        { role: 'frontend', status: 'online', activity: 'working', presence },
        false,
        now + ms,
      );
    expect(at(9999)).toMatchObject({ label: '切换监听中', dot: 'live' });
    expect(at(10000)).toMatchObject({ label: '等待恢复监听 · 10 秒', dot: 'working' });
    expect(at(59999)?.label).toBe('等待恢复监听 · 59 秒');
    expect(at(60000)?.label).toBe('等待恢复监听 · 1 分钟');
    expect(at(60000)?.tips.join(' ')).toContain('上次监听结束');
    expect(at(60000)?.tips.join(' ')).toContain('恢复后可以补读');
    expect(
      withPresence({ state: 'renewing', since: 'invalid' }, { activity: 'working' }),
    ).toContain('处理中');
  });

  it('shows renewing and interrupted with a duration', () => {
    const r = withPresence({ state: 'renewing', since: ago(2) }, { activity: 'working' });
    expect(r).toContain('等待恢复监听 · 2 分钟');
    const i = withPresence({ state: 'interrupted', since: ago(3) }, { activity: 'working' });
    expect(i).toContain('监听异常中断 · 3 分钟');
    expect(i).toContain('bg-red-dot');
  });

  it('keeps 未在监听 for idle and puts the reason in the detail', () => {
    const html = withPresence({ state: 'interrupted', since: ago(5) }, { activity: 'idle' });
    expect(html).toContain('未在监听');
    expect(html).not.toContain('监听异常中断 ·');
    expect(html).toContain('需提醒');
  });

  it('a hanging wait wins over presence', () => {
    const html = withPresence({ state: 'interrupted', since: ago(5) }, { activity: 'listening' });
    expect(html).toContain('正在监听');
    expect(html).not.toContain('监听异常中断');
  });

  it('waiting for the user is calm, even when idle or with pending replies', () => {
    const html = withPresence({ state: 'waiting_for_user', since: ago(4) }, { activity: 'idle' });
    expect(html).toContain('等待用户确认 · 4 分钟');
    expect(html).toContain('bg-yellow-400');
    expect(html).toContain('1 个待回复');
    expect(html).not.toContain('需提醒');
    expect(html).not.toContain('text-red');
    expect(html).not.toContain('未在监听');
  });

  it('flags a long wait and suggests negotiated handover only for the host', () => {
    const presence = { state: 'waiting_for_user', since: ago(20), overdue: true };
    const member = render({ presence, activity: 'working' } as Partial<Member>);
    expect(member).not.toContain('协商移交');
    const host = renderToStaticMarkup(
      createElement(Members, {
        room: { status: 'open', stage: 'discuss' },
        hostId: 'p1',
        members: [
          {
            participant_id: 'p1',
            role: 'backend',
            handle: 'backend',
            display_name: 'backend',
            owner: null,
            repo: null,
            client: { name: 'cursor' },
            last_seen_at: now ? new Date(now).toISOString() : '',
            ready: false,
            status: 'online',
            activity: 'working',
            owed_question_seqs: [],
            presence,
          } as Member,
        ],
      }),
    );
    expect(host).toContain('主持人等待较久，可协商移交主持');
    expect(host).not.toContain('自动移交主持');
  });

  it('ignores presence for offline members and unknown states', () => {
    expect(withPresence({ state: 'interrupted', since: ago(5) }, { status: 'offline' })).toContain(
      '离线',
    );
    expect(withPresence({ state: 'bogus', since: ago(5) }, { activity: 'working' })).toContain(
      '处理中',
    );
    expect(render({ activity: 'working' })).toContain('处理中');
  });
});

describe('temporary guardian listener line (design 12.5)', () => {
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const withListener = (state: string, extra: Partial<Member> = {}) =>
    render({
      listener: { state, since: ago(3) },
      owed_question_seqs: [],
      ...extra,
    } as Partial<Member>);

  it('never gives the default primary session its own line', () => {
    for (const extra of [
      { activity: 'listening' },
      { activity: 'idle' },
      { activity: 'working' },
      { status: 'offline' },
      { activity: 'listening', presence: { state: 'waiting_for_user', since: ago(1) } },
    ] as Partial<Member>[])
      expect(withListener('primary', extra)).not.toContain('主会话监听');
  });

  it('shows a pending takeover without claiming anyone listens', () => {
    const html = withListener('pending', { activity: 'working' });
    expect(html).toContain('等待接管 · 3 分钟');
    expect(html).not.toContain('子代理代守中');
    expect(html).not.toContain('主会话监听');
  });

  it('shows the guardian as watching only with a real hanging wait', () => {
    expect(withListener('guardian', { status: 'waiting', activity: 'listening' })).toContain(
      '子代理代守中',
    );
    expect(withListener('guardian', { activity: 'listening' })).toContain('子代理代守中 · 3 分钟');
    for (const extra of [
      { activity: 'idle' },
      { activity: 'working' },
      { activity: undefined },
      { status: 'offline' },
      { activity: 'listening', presence: { state: 'waiting_for_user', since: ago(1) } },
    ] as Partial<Member>[]) {
      const html = withListener('guardian', extra);
      expect(html).not.toContain('子代理代守中');
      expect(html).toContain('代守已登记，未在等待');
    }
  });

  it('shows an interrupted guardian apart from presence and development', () => {
    const html = withListener('interrupted', { activity: 'idle' });
    expect(html).toContain('代守中断 · 3 分钟');
    expect(html).toContain('未在监听');
    expect(html).not.toContain('子代理代守中');
  });

  it('keeps old foreground and background members unchanged', () => {
    for (const listener of [
      undefined,
      null,
      { state: 'bogus', since: ago(1) },
      { state: 'guardian' },
    ]) {
      const html = render({
        listener,
        activity: 'listening',
        owed_question_seqs: [],
      } as Partial<Member>);
      expect(html).toContain('正在监听');
      for (const t of ['主会话监听', '等待接管', '代守', '子代理']) expect(html).not.toContain(t);
    }
  });

  it('hides it for Web seats and members who left, and never renders credentials', () => {
    expect(
      withListener('guardian', { client: { name: 'web' }, activity: 'listening' }),
    ).not.toContain('代守');
    expect(withListener('guardian', { status: 'left' })).not.toContain('代守');
    const html = withListener('guardian', {
      activity: 'listening',
      listener: { state: 'guardian', since: ago(1), ticket: 'tkt', guard_token: 'gt' },
    } as unknown as Partial<Member>);
    expect(html).not.toMatch(/tkt|gt"|ticket|guard_token|reclaim/);
  });
});
