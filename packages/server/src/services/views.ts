import type {
  ApprovalView,
  ListenerView,
  MemberActivity,
  MemberView,
  MessageView,
  PresenceView,
  RoomView,
} from '@agentcowork/shared';
import { toDevelopmentView } from '../domain/development.js';
import { handleOf, type Message, type Participant, type Room } from '../domain/models.js';

export function toMessageView(message: Message, names: Map<string, string>): MessageView {
  const sender =
    message.senderType === 'system'
      ? 'system'
      : message.participantId
        ? (names.get(message.participantId) ?? message.participantId)
        : (message.senderName ?? message.senderType);
  return {
    seq: message.seq,
    sender_type: message.senderType,
    participant_id: message.participantId,
    sender,
    sender_role: message.senderRole ?? null,
    kind: message.kind,
    content: message.content,
    mentions: message.mentions,
    reply_to_seq: message.replyToSeq,
    evidence: message.evidence,
    ready: message.ready,
    created_at: new Date(message.createdAt).toISOString(),
  };
}

export function toMemberView(
  p: Participant,
  activity?: MemberActivity,
  presence?: PresenceView,
  listener?: ListenerView,
  approval?: ApprovalView,
): MemberView {
  return {
    participant_id: p.id,
    role: p.role,
    handle: handleOf(p),
    display_name: p.displayName,
    owner: p.owner,
    status: p.status,
    repo: p.repo,
    client: p.client,
    last_seen_at: new Date(p.lastSeenAt).toISOString(),
    ...(activity ? { activity } : {}),
    ...(presence ? { presence } : {}),
    ...(listener ? { listener } : {}),
    ...(approval && { approval }),
    ...(p.development ? { development: toDevelopmentView(p.development) } : {}),
  };
}

export function toMemberStatus(
  p: Participant,
  activity?: MemberActivity,
  presence?: PresenceView,
  listener?: ListenerView,
  approval?: ApprovalView,
) {
  return {
    participant_id: p.id,
    role: p.role,
    handle: handleOf(p),
    display_name: p.displayName,
    status: p.status,
    last_seen_at: new Date(p.lastSeenAt).toISOString(),
    ...(activity ? { activity } : {}),
    ...(presence ? { presence } : {}),
    ...(listener ? { listener } : {}),
    ...(approval && { approval }),
    ...(p.development ? { development: toDevelopmentView(p.development) } : {}),
  };
}

export function toRoomView(room: Room, members: Participant[]): RoomView {
  const host = members.find((p) => p.id === room.hostParticipantId);
  return {
    id: room.id,
    slug: room.slug,
    title: room.title,
    type: room.type,
    stage: room.stage,
    status: room.status,
    host: host ? { participant_id: host.id, display_name: host.displayName } : null,
  };
}

export function nameIndex(members: Participant[]): Map<string, string> {
  return new Map(members.map((p) => [p.id, p.displayName]));
}
