import { describe, expect, it } from 'vitest';
import { firstLine } from '@agentcowork/shared';
import { boardLabel, sortBoardKeys } from '../src/lib/format';
import { inviteText, roomUrl, summaryText } from '../src/lib/share';

describe('team chat texts', () => {
  const room = {
    slug: 'REQ-9',
    title: '部分退款',
    type: 'feature' as const,
    stage: 'research' as const,
  };

  it('invite has the room and connect links but never a token', () => {
    const text = inviteText('http://10.0.0.5:7420/', room);
    expect(text).toContain('REQ-9「部分退款」');
    expect(text).toContain('当前阶段：调研');
    expect(text).toContain('http://10.0.0.5:7420/#/rooms/REQ-9');
    expect(text).toContain('http://10.0.0.5:7420/#/connect/REQ-9');
    expect(text).toContain('加入房间 REQ-9');
    expect(text).not.toMatch(/token=|acw_|Bearer/);
  });

  it('summary text carries the summary and the room link', () => {
    const lines = summaryText('http://h', room, '\n结论：3.6 上线\n- 后端：Bob\n').split('\n');
    expect(lines[0]).toContain('REQ-9「部分退款」');
    expect(lines.slice(1)).toEqual([
      '结论：3.6 上线',
      '- 后端：Bob',
      '完整结论板：http://h/#/rooms/REQ-9',
    ]);
    expect(roomUrl('http://h/', 'A B')).toBe('http://h/#/rooms/A%20B');
  });

  it('summary is named and listed first on the board', () => {
    expect(boardLabel('summary')).toBe('总结');
    expect(sortBoardKeys(['contract', 'summary', 'requirement'])[0]).toBe('summary');
    expect(firstLine('\n\n# 订单支持部分退款\n正文')).toBe('订单支持部分退款');
    expect(firstLine('- 1. x')).toBe('1. x');
    expect(firstLine('3.6 上线')).toBe('3.6 上线');
    expect(firstLine('#123 修复')).toBe('#123 修复');
    expect(firstLine('**结论**：周五上线')).toBe('结论：周五上线');
  });
});
