import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { REOPEN_TEXT, RoomControls } from '../src/components/RoomControls';
import { DialogProvider } from '../src/components/ui/dialog';
import type { Api } from '../src/lib/api';
import { GUIDE_SECTIONS } from '../src/lib/guide';

function render(status: string) {
  return renderToStaticMarkup(
    createElement(
      DialogProvider,
      null,
      createElement(RoomControls, {
        api: {} as Api,
        name: '',
        slug: 'REQ-1',
        stages: ['briefing', 'discuss'],
        currentStage: 'discuss',
        status,
        members: [],
        onChanged: () => {},
      }),
    ),
  );
}

describe('reopening a closed room (design 8.5)', () => {
  it('offers only "reopen" on a closed room', () => {
    const html = render('closed');
    expect(html).toContain('重新打开');
    expect(html).not.toContain('关闭房间');
    expect(html).not.toContain('暂停房间');
  });

  it('keeps the usual controls on an open room', () => {
    const html = render('open');
    expect(html).toContain('关闭房间');
    expect(html).not.toContain('重新打开');
  });

  it('says the room comes back paused and approvals do not', () => {
    for (const text of [REOPEN_TEXT, GUIDE_SECTIONS.find((s) => s.id === 'human')!.body]) {
      expect(text).toContain('暂停');
      expect(text).toContain('原身份接回');
      expect(text).toContain('开发确认不会恢复');
    }
  });
});
