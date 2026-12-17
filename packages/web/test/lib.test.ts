import type { MessageView } from '@agentcowork/shared';
import { describe, expect, it } from 'vitest';
import {
  absentConfirmText,
  boardLabel,
  clientLabel,
  FEEDBACK_CATEGORY_LABELS,
  FEEDBACK_STATUS_LABELS,
  groupNotices,
  memberDetails,
  mergeMessages,
  offlineFor,
  relativeTime,
  replyRole,
  sortBoardKeys,
  stageProgress,
  targetLabel,
  roomTypeName,
  toolLabel,
  toolName,
} from '../src/lib/format';
import { stripToken } from '../src/lib/api';
import { SseParser } from '../src/lib/sse';

const msg = (seq: number, content = `m${seq}`) => ({ seq, content }) as MessageView;

describe('SseParser', () => {
  it('parses events split across chunks and skips comments', () => {
    const p = new SseParser();
    expect(p.push(': keep-alive\n\nevent: mess')).toEqual([]);
    expect(p.push('age\ndata: {"seq":1}\n\nevent: members\ndata: {}\n')).toEqual([
      { event: 'message', data: '{"seq":1}' },
    ]);
    expect(p.push('\n')).toEqual([{ event: 'members', data: '{}' }]);
  });

  it('joins multi-line data and handles CRLF', () => {
    const p = new SseParser();
    expect(p.push('data: a\r\ndata: b\r\n\r\n')).toEqual([{ event: 'message', data: 'a\nb' }]);
  });
});

describe('format helpers', () => {
  it('mergeMessages dedupes by seq and keeps order', () => {
    const merged = mergeMessages([msg(1), msg(3)], [msg(2), msg(3, 'new')]);
    expect(merged.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(merged[2]!.content).toBe('new');
  });

  it('stageProgress locates the current stage', () => {
    expect(stageProgress(['a', 'b', 'done'], 'b')).toEqual({ index: 1, total: 3, done: false });
    expect(stageProgress(['a', 'done'], 'done').done).toBe(true);
  });

  it('sortBoardKeys follows the design order', () => {
    expect(
      sortBoardKeys([
        'todos',
        'plan.frontend',
        'contract',
        'requirement',
        'zzz',
        'context.backend',
      ]),
    ).toEqual(['requirement', 'context.backend', 'contract', 'plan.frontend', 'todos', 'zzz']);
  });

  it('relativeTime', () => {
    const now = Date.parse('2026-10-22T12:00:00Z');
    expect(relativeTime('2026-10-22T11:59:40Z', now)).toBe('刚刚');
    expect(relativeTime('2026-10-22T11:45:00Z', now)).toBe('15 分钟前');
    expect(relativeTime('2026-10-22T09:00:00Z', now)).toBe('3 小时前');
    expect(relativeTime(null, now)).toBe('—');
  });
});

describe('offline helpers', () => {
  const now = Date.parse('2026-11-17T10:00:00Z');
  const ago = (ms: number) => new Date(now - ms).toISOString();

  it('formats how long a member has been offline', () => {
    expect(offlineFor(ago(10_000), now)).toBe('离线 1 分钟');
    expect(offlineFor(ago(12 * 60_000), now)).toBe('离线 12 分钟');
    expect(offlineFor(ago(3 * 3_600_000 + 5), now)).toBe('离线 3 小时');
    expect(offlineFor(ago(50 * 3_600_000), now)).toBe('离线 2 天');
  });

  it('labels mention targets by display name, keeping roles', () => {
    const members = [{ participant_id: 'p_1', display_name: 'frontend·bob' }];
    expect(targetLabel('p_1', members)).toBe('frontend·bob');
    expect(targetLabel('backend', members)).toBe('backend');
  });

  it('lists absent members and their unanswered questions before advancing', () => {
    const text = absentConfirmText(
      'align',
      [
        {
          participant_id: 'p_1',
          display_name: 'frontend·bob',
          role: 'frontend',
          last_seen_at: ago(20 * 60_000),
          pending_question_seqs: [12, 15],
        },
        {
          participant_id: 'p_2',
          display_name: 'app·carol',
          role: 'app',
          last_seen_at: ago(5 * 60_000),
          pending_question_seqs: [],
        },
      ],
      now,
    );
    expect(text).toContain(
      'frontend·bob（frontend）离线 20 分钟，还有 2 个点名的问题没回答（#12、#15）',
    );
    expect(text).toContain('app·carol（app）离线 5 分钟\n');
    expect(text).toMatch(/仍要推进吗/);
  });
});

describe('stripToken', () => {
  it('keeps the route and drops the token', () => {
    expect(stripToken('#token=abc')).toBe('');
    expect(stripToken('#token=abc&/rooms/REQ-1')).toBe('#/rooms/REQ-1');
    expect(stripToken('#/rooms/REQ-1&token=abc')).toBe('#/rooms/REQ-1');
    expect(stripToken('#/rooms/REQ-1')).toBe('#/rooms/REQ-1');
  });
});

describe('replyRole', () => {
  it('answers as the role the question waits for', () => {
    expect(replyRole('', ['product'])).toBe('product');
    expect(replyRole('frontend', ['product', 'ui'])).toBe('product');
  });
  it('keeps the current role when it is addressed, or when no role is', () => {
    expect(replyRole('ui', ['product', 'ui'])).toBe('ui');
    expect(replyRole('qa', [])).toBe('qa');
    expect(replyRole('qa', ['@all', 'p_abc123'])).toBe('qa');
  });
});

describe('groupNotices', () => {
  const msg = (seq: number, sender_type: 'agent' | 'system') => ({ seq, sender_type });

  it('collapses runs of three or more system messages', () => {
    const grouped = groupNotices([
      msg(1, 'system'),
      msg(2, 'agent'),
      msg(3, 'system'),
      msg(4, 'system'),
      msg(5, 'system'),
      msg(6, 'agent'),
    ]);
    expect(grouped).toEqual([
      msg(1, 'system'),
      msg(2, 'agent'),
      [msg(3, 'system'), msg(4, 'system'), msg(5, 'system')],
      msg(6, 'agent'),
    ]);
  });

  it('keeps short runs and a trailing run', () => {
    const grouped = groupNotices([
      msg(1, 'agent'),
      msg(2, 'system'),
      msg(3, 'system'),
      msg(4, 'agent'),
      msg(5, 'system'),
      msg(6, 'system'),
      msg(7, 'system'),
    ]);
    expect(grouped).toEqual([
      msg(1, 'agent'),
      msg(2, 'system'),
      msg(3, 'system'),
      msg(4, 'agent'),
      [msg(5, 'system'), msg(6, 'system'), msg(7, 'system')],
    ]);
  });
});

describe('boardLabel', () => {
  it('names known sections in Chinese', () => {
    expect(boardLabel('requirement')).toBe('需求');
    expect(boardLabel('plan.app.shop-ios')).toBe('App 方案 · shop-ios');
    expect(boardLabel('open_questions')).toBe('待确认问题');
    expect(boardLabel('bug.root_cause')).toBe('根因');
  });

  it('prefixes per-role sections with the role', () => {
    expect(boardLabel('context.backend')).toBe('后端现状');
    expect(boardLabel('plan.app')).toBe('App 方案');
    expect(boardLabel('context.kms')).toBe('kms 现状');
  });

  it('keeps unknown keys', () => {
    expect(boardLabel('notes')).toBe('notes');
    expect(boardLabel('misc.backend')).toBe('misc.backend');
  });
});

describe('feedback labels', () => {
  it('describes the client with optional versions', () => {
    expect(clientLabel(null)).toBe('');
    expect(clientLabel({ name: 'codex' })).toBe('codex');
    expect(clientLabel({ name: 'codex', version: '1.2' })).toBe('codex 1.2');
    expect(clientLabel({ name: 'codex', version: '1.2', skill_version: '0.4' })).toBe(
      'codex 1.2 · skill 0.4',
    );
  });

  it('has a Chinese label for every category and status', () => {
    expect(Object.keys(FEEDBACK_CATEGORY_LABELS)).toEqual(['bug', 'ux', 'docs', 'feature']);
    expect(FEEDBACK_STATUS_LABELS.wontfix).toBe('不处理');
  });
});

describe('tool and model labels', () => {
  it('keeps the full repository, branch, handshake version and model in sidebar tips', () => {
    const name = 'web-client-'.repeat(12);
    const model = 'long-model-'.repeat(8);
    expect(
      memberDetails({
        repo: { name, branch: 'feature/summary' },
        client: {
          name: 'cursor',
          version: 'old',
          model,
          mcp_client: { name: 'cursor', version: '2.0.10' },
        },
      }),
    ).toBe(`仓库：${name}\n分支：feature/summary\n工具：Cursor 2.0.10\n模型：${model}`);
  });

  it('omits missing fields and distinguishes an unreported model', () => {
    expect(memberDetails({ repo: { name: 'web' }, client: null })).toBe('仓库：web');
    expect(memberDetails({ repo: null, client: { name: 'codex' } })).toBe(
      '工具：Codex\n模型：未上报',
    );
  });

  it('names tools and prefers the MCP handshake', () => {
    expect(toolName('claude-code')).toBe('Claude Code');
    expect(toolName('antigravity-client')).toBe('Antigravity');
    expect(toolName('dsh')).toBe('DeepSeek Harness');
    expect(toolName('pi')).toBe('pi');
    for (const name of ['grok', 'grok-cli', 'Grok Build', 'grok-shell-agentcowork'])
      expect(toolName(name)).toBe('Grok Build');
    expect(toolName('grok-4')).toBe('grok-4');
    expect(toolName('cursor-agent')).toBe('Cursor');
    expect(toolName('pidgin')).toBe('pidgin');
    expect(toolName('my-agent')).toBe('my-agent');
    expect(
      toolLabel({
        name: 'claude-code',
        model: 'claude-sonnet-4-5',
        mcp_client: { name: 'claude-code', version: '2.1.339' },
      }),
    ).toBe('Claude Code 2.1.339 · claude-sonnet-4-5');
    expect(toolLabel({ name: 'codex' })).toBe('Codex');
    expect(toolLabel(null)).toBe('');
  });
});

describe('room types', () => {
  it('names the three room types', () => {
    expect(roomTypeName('feature')).toBe('需求讨论');
    expect(roomTypeName('bug')).toBe('Bug 排查');
    expect(roomTypeName('discussion')).toBe('问题讨论');
  });
});
