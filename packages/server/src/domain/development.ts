import type { DevelopmentStatus, DevelopmentView, RoomType, Stage } from '@agentcowork/shared';
import { isWebSeat, type Delivery, type Participant, type Room } from './models.js';

/**
 * A member's development progress (design 8.8), stored as JSON in participants.development. It is
 * separate from presence: whether the agent is listening says nothing about whether it develops.
 */
export interface DevelopmentProgress {
  status: DevelopmentStatus;
  /** Version of the board section the work is based on; null when the member read none. */
  contractVersion: number | null;
  updatedAt: number;
  /**
   * The delivery this status stands on (implemented, deployed, or passed after a deployment).
   * Starting work again clears it, so an older delivery can never pass a restarted piece of work.
   */
  deliveryId?: string | null;
  /** Only clients that explicitly use msg_post.development can confirm verification. */
  tracksVerification?: boolean;
}

/** Whether the room is in a stage where members develop (feature integrate, bug fix / verify). */
export function isDevelopmentStage(type: RoomType, stage: Stage): boolean {
  if (type === 'feature') return stage === 'integrate';
  return type === 'bug' && (stage === 'fix' || stage === 'verify');
}

/** Sides that ship code and report it with delivery_report; product, UI and QA never deliver. */
export function implementsCode(role: string): boolean {
  return role === 'frontend' || role === 'backend' || role === 'app' || role.startsWith('custom:');
}

/** Work that has started and is not finished or abandoned: a contract change concerns it. */
export function isInProgress(status: DevelopmentStatus): boolean {
  return (
    status === 'pending' ||
    status === 'developing' ||
    status === 'implemented' ||
    status === 'deployed'
  );
}

/** The work is based on an older board version than the current one (or on none, once one exists). */
export function isBehind(progress: DevelopmentProgress, current: number | null): boolean {
  return (
    current !== null && (progress.contractVersion === null || progress.contractVersion < current)
  );
}

/**
 * Why a registered progress contradicts "this side is ready"; undefined when it does not. A member
 * that never registered progress is never held: old skills keep the old flow.
 */
export function holdReason(
  progress: DevelopmentProgress | null | undefined,
  current: number | null,
): string | undefined {
  if (!progress) return undefined;
  if (progress.status === 'pending') return 'has not started development';
  if (progress.status === 'developing') return 'is still developing';
  if (progress.status === 'failed') return 'reported a failed integration';
  if (isBehind(progress, current)) {
    return progress.contractVersion === null
      ? `reported its progress without a contract version, the board has v${current}`
      : `worked on contract v${progress.contractVersion}, the board has v${current}`;
  }
  return undefined;
}

/** Present agents whose progress contradicts a "ready / everyone is ready" statement. */
export function heldMembers(
  room: Pick<Room, 'type' | 'stage'>,
  members: readonly Participant[],
  current: number | null,
): Map<string, string> {
  const held = new Map<string, string>();
  if (!isDevelopmentStage(room.type, room.stage)) return held;
  for (const m of members) {
    if ((m.status !== 'online' && m.status !== 'waiting') || isWebSeat(m)) continue;
    const progress = m.development;
    const reason = holdReason(progress, current);
    if (reason) held.set(m.id, reason);
    else if (
      room.stage !== 'fix' &&
      progress?.tracksVerification &&
      implementsCode(m.role) &&
      progress.status !== 'passed'
    ) {
      held.set(m.id, 'has not reported successful verification of this delivery');
    }
  }
  return held;
}

/** Members whose unfinished work is based on an older (or no) board version than `version`. */
export function membersBehind(members: readonly Participant[], version: number): Participant[] {
  return members.filter(
    (m) =>
      m.status !== 'left' &&
      !isWebSeat(m) &&
      !!m.development &&
      isInProgress(m.development.status) &&
      isBehind(m.development, version),
  );
}

export function toDevelopmentView(progress: DevelopmentProgress): DevelopmentView {
  return {
    status: progress.status,
    contract_version: progress.contractVersion,
    updated_at: new Date(progress.updatedAt).toISOString(),
  };
}

/**
 * The progress a delivery_report leads to; undefined outside the stages where progress counts.
 * Members that never reported progress get one too: a real delivery is a fact.
 */
export function progressFromDelivery(
  room: Pick<Room, 'type' | 'stage'>,
  delivery: Delivery,
  previous: DevelopmentProgress | null,
): DevelopmentProgress | undefined {
  if (!isDevelopmentStage(room.type, room.stage)) return undefined;
  return {
    status: delivery.status,
    contractVersion: delivery.contractVersion,
    updatedAt: delivery.createdAt,
    deliveryId: delivery.id,
    tracksVerification: previous?.tracksVerification ?? false,
  };
}
