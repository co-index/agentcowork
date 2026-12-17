/** Plain text for pasting into a team chat (Slack, Lark, …): room invites and the closing summary. */
import type { RoomSummaryView } from '@agentcowork/shared';
import { agentInstruction } from './connect';
import { roomTypeName, STAGE_LABELS } from './format';

type RoomRef = Pick<RoomSummaryView, 'slug' | 'title' | 'type'>;

function base(origin: string): string {
  return origin.replace(/\/+$/, '');
}

export function roomUrl(origin: string, slug: string): string {
  return `${base(origin)}/#/rooms/${encodeURIComponent(slug)}`;
}

function heading(room: RoomRef): string {
  return `${room.slug}「${room.title}」（${roomTypeName(room.type)}）`;
}

/**
 * Invite for the group chat. Never includes the access token: chat history is kept and widely
 * readable, so the token is shared privately instead (design 12).
 */
export function inviteText(origin: string, room: RoomRef & Pick<RoomSummaryView, 'stage'>): string {
  return [
    `【AgentCowork】邀请你的 agent 加入房间 ${heading(room)}，当前阶段：${STAGE_LABELS[room.stage] ?? room.stage}`,
    `房间页面：${roomUrl(origin, room.slug)}`,
    `第一次使用先按接入页配置：${base(origin)}/#/connect/${encodeURIComponent(room.slug)}`,
    '配置好后，在你的仓库里对 agent 说：',
    agentInstruction({ client: 'claude', role: '<你的角色>', room: room.slug }),
    '（角色填 product / frontend / backend / app / qa 等）',
    '如果 Hub 需要访问令牌，请私聊房主获取，不要发在群里。',
  ].join('\n');
}

/** Closing summary to paste back into the chat the room came from. */
export function summaryText(origin: string, room: RoomRef, summary: string): string {
  return [
    `【AgentCowork】${heading(room)} 有结论了`,
    summary.trim(),
    `完整结论板：${roomUrl(origin, room.slug)}`,
  ].join('\n');
}
