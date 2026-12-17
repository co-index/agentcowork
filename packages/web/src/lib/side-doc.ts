import type { BoardSectionView, DeliveryView, PendingQuestionView } from '@agentcowork/shared';
import type { RoomDetail } from './api';
import { deliverySummary, groupDeliveries } from './deliveries';
import { boardLabel, roomTypeName, sortBoardKeys, STAGE_LABELS } from './format';

/** Board keys that belong to one side (member handle): context.<handle> and plan.<handle>. */
const SIDE_KEY = /^(context|plan)\.(.+)$/;

/**
 * The testers' view: always offered, with or without a qa member. It leads with the test
 * document and adds every side's plan, which testers need to know what each side delivers.
 */
export const TEST_VIEW = '@test';
export const TEST_VIEW_LABEL = '测试 · 测试文档';
const TEST_PLAN = 'test_plan';

/** qa members (handle "qa" or "qa.<name>") are covered by the test view, not listed as sides. */
const isTester = (handle: string) => handle === 'qa' || handle.startsWith('qa.');

export interface Side {
  /** Member handle, e.g. "frontend" or "backend.account-service". */
  handle: string;
  /** "前端", "后端 · account-service". */
  label: string;
  /** No member in the room has this handle any more; only its board sections are left. */
  gone: boolean;
}

/** Display name of a side, from the label of its plan section ("后端方案 · x" → "后端 · x"). */
export function sideLabel(handle: string): string {
  return boardLabel(`plan.${handle}`).replace(/ ?方案/, '');
}

/**
 * Sides a room's board can be split into: agent members, plus every handle that has a
 * context./plan. section. Web seats (humans) are not a side.
 */
export function boardSides(keys: string[], members: RoomDetail['members']): Side[] {
  // Members in join order first, then sides that only left sections behind (e.g. removed members).
  const handles = new Set<string>();
  for (const m of members) {
    if (m.client?.name !== 'web') handles.add(m.handle ?? m.role);
  }
  for (const key of sortBoardKeys(keys)) {
    const m = SIDE_KEY.exec(key);
    if (m) handles.add(m[2]!);
  }
  const present = new Set(members.map((m) => m.handle ?? m.role));
  return [...handles]
    .filter((h) => !isTester(h))
    .map((handle) => ({
      handle,
      label: sideLabel(handle),
      gone: !present.has(handle),
    }));
}

/**
 * Keys shown for one side: everything shared plus that side's own context and plan. The test
 * view puts the test document right after the requirement and keeps the testers' own sections.
 */
export function keysForSide(keys: string[], handle: string | null): string[] {
  const sorted = sortBoardKeys(keys);
  if (!handle) return sorted;
  const shown = sorted.filter((key) => {
    const m = SIDE_KEY.exec(key);
    if (!m) return true;
    return handle === TEST_VIEW ? isTester(m[2]!) : m[2] === handle;
  });
  if (handle !== TEST_VIEW || !shown.includes(TEST_PLAN)) return shown;
  const rest = shown.filter((k) => k !== TEST_PLAN);
  const at = rest[0] === 'requirement' ? 1 : 0;
  return [...rest.slice(0, at), TEST_PLAN, ...rest.slice(at)];
}

interface DocInput {
  room: RoomDetail['room'];
  board: Record<string, BoardSectionView>;
  members: RoomDetail['members'];
  pending: PendingQuestionView[];
  /** Delivery records, newest first (design 8.8); omitted by callers that have none. */
  deliveries?: DeliveryView[];
  /** null: the whole board. */
  handle: string | null;
  now?: Date;
}

/**
 * A Markdown document for one side (or the whole board): the shared sections, the side's own
 * context and plan, its unanswered questions, and the other sides' plans as an appendix.
 */
export function boardDocument({
  room,
  board,
  members,
  pending,
  deliveries = [],
  handle,
  now = new Date(),
}: DocInput) {
  const keys = Object.keys(board);
  const own = keysForSide(keys, handle);
  const tests = handle === TEST_VIEW;
  const label = tests ? '测试文档' : handle ? sideLabel(handle) : '完整结论板';
  const lines: string[] = [
    `# ${room.title} · ${label}`,
    '',
    `> 房间 ${room.slug} · ${roomTypeName(room.type)} · 阶段：${
      STAGE_LABELS[room.stage] ?? room.stage
    } · 导出于 ${formatTime(now)}`,
    `> 内容来自 AgentCowork 结论板，以房间里的最新版本为准。`,
    '',
  ];

  if (tests && !board[TEST_PLAN]) {
    lines.push(
      '## 测试用例与结果',
      '',
      `> 房间还没有测试文档（结论板 \`${TEST_PLAN}\`）。按规则在定稿阶段由测试成员起草，没有测试成员时由主持人起草，各端补充本端用例。`,
      '',
    );
  }
  for (const key of own) {
    const m = SIDE_KEY.exec(key);
    const title =
      key === TEST_PLAN && tests
        ? '测试用例与结果'
        : handle && !tests && m
          ? m[1] === 'context'
            ? '本端现状'
            : '本端方案'
          : boardLabel(key);
    lines.push(...sectionBlock(title, board[key]!));
  }

  lines.push(...deliveryBlock(deliveries, handle));

  if (handle) {
    const mine = members.filter((m) =>
      tests ? isTester(m.handle ?? m.role) : (m.handle ?? m.role) === handle,
    );
    const owed = pending.filter((q) => mine.some((m) => m.owed_question_seqs.includes(q.seq)));
    if (owed.length) {
      lines.push(tests ? '## 测试还欠回答的问题' : '## 本端还欠回答的问题', '');
      for (const q of owed) {
        lines.push(`- **#${q.seq}** ${q.sender}：${firstLine(q.content)}`);
      }
      lines.push('');
    }
    const others = sortBoardKeys(keys).filter((key) => {
      const m = SIDE_KEY.exec(key);
      return m && m[1] === 'plan' && m[2] !== handle && !(tests && isTester(m[2]!));
    });
    if (others.length) {
      lines.push('---', '', tests ? '## 附录：各端方案' : '## 附录：其他端方案', '');
      for (const key of others) lines.push(...sectionBlock(boardLabel(key), board[key]!, 3));
    }
  }
  return (
    lines
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trimEnd() + '\n'
  );
}

/**
 * Delivery section: one side's records, the test view's and the whole board's every member.
 * Each member's latest record leads; earlier ones follow in a short list.
 */
function deliveryBlock(deliveries: DeliveryView[], handle: string | null): string[] {
  const shown = deliveries.filter((d) =>
    handle === null || handle === TEST_VIEW ? true : d.handle === handle,
  );
  if (shown.length === 0) return [];
  const lines = [handle && handle !== TEST_VIEW ? '## 本端交付记录' : '## 各端交付记录', ''];
  for (const { latest, earlier } of groupDeliveries(shown)) {
    lines.push(
      `- **${latest.display_name}**：${deliverySummary(latest)}（${formatTime(new Date(latest.created_at))}）`,
    );
    if (latest.differences) lines.push(`  - 与契约的差异：${oneLine(latest.differences)}`);
    if (latest.note) lines.push(`  - 备注：${oneLine(latest.note)}`);
    for (const d of earlier) {
      lines.push(`  - 更早（${formatTime(new Date(d.created_at))}）：${deliverySummary(d)}`);
    }
  }
  lines.push('');
  return lines;
}

const oneLine = (text: string) => text.trim().replace(/\s*\n\s*/g, ' ');

/** File name for a downloaded document: REQ-XXXXXX-frontend.mall-web.md. */
export function documentFileName(slug: string, handle: string | null): string {
  if (handle === TEST_VIEW) return `${slug}-test-plan.md`;
  const part = handle ? handle.replace(/[^\w.-]+/g, '-') : 'board';
  return `${slug}-${part}.md`;
}

function sectionBlock(title: string, s: BoardSectionView, level = 2): string[] {
  const based = s.based_on
    ? ` · 基于 ${[s.based_on.branch, s.based_on.commit].filter(Boolean).join(' @ ')}`
    : '';
  return [
    `${'#'.repeat(level)} ${title}`,
    '',
    `<sub>v${s.version} · ${s.updated_by} · ${formatTime(new Date(s.updated_at))}${based}</sub>`,
    '',
    demoteHeadings(s.content.trim(), level),
    '',
  ];
}

/** Pushes headings inside a section below the section's own heading, outside code fences. */
function demoteHeadings(text: string, level: number): string {
  let fenced = false;
  return text
    .split('\n')
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
      if (fenced) return line;
      const m = /^(#{1,6})(\s.*)$/.exec(line);
      return m ? `${'#'.repeat(Math.min(6, m[1]!.length + level))}${m[2]}` : line;
    })
    .join('\n');
}

function firstLine(text: string): string {
  const line = text.trim().split('\n')[0] ?? '';
  return line.length > 160 ? `${line.slice(0, 160)}…` : line;
}

function formatTime(d: Date): string {
  return d.toLocaleString('zh-CN', { hour12: false });
}

/** Saves text as a file through the browser. */
export function downloadText(fileName: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
