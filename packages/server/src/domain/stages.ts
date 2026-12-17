import {
  BUG_STAGES,
  DISCUSSION_STAGES,
  FEATURE_STAGES,
  type RoomType,
  type Stage,
} from '@agentcowork/shared';

/**
 * How many times non-host members together may move a room back to an earlier stage, so two
 * agents cannot drag it back and forth (design 8.3).
 */
export const MEMBER_ROLLBACK_LIMIT = 3;

/** Default room-wide cap on agent messages before the room pauses for a human. */
export const ROOM_MESSAGE_BUDGET = 300;

/** A room with no new message for this long is paused so agents stop polling. */
export const IDLE_PAUSE_MS = 30 * 60 * 1000;

/**
 * While a question waits for a human (no agent can answer it), the idle pause waits this long
 * instead, so agents are still there when the human answers (design 9.2).
 */
export const HUMAN_WAIT_PAUSE_MS = 8 * 60 * 60 * 1000;

/** "30 minutes", "8 hours", "1 hour 30 minutes". */
export function formatDuration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  const part = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;
  if (h === 0) return part(m, 'minute');
  return m === 0 ? part(h, 'hour') : `${part(h, 'hour')} ${part(m, 'minute')}`;
}

/**
 * The stage where the sides test together (feature: integrate, bug: verify). Moving to it or past
 * it needs a test document on the board (design 8.3).
 */
export function verificationStage(type: RoomType): Stage | undefined {
  if (type === 'discussion') return undefined; // no test document: nothing is built
  return type === 'feature' ? 'integrate' : 'verify';
}

/** Board sections that must exist before the verification stage (design 6.2, 8.3). */
export const REQUIRED_BEFORE_VERIFICATION = ['test_plan'] as const;

export function stagesFor(type: RoomType): readonly Stage[] {
  if (type === 'discussion') return DISCUSSION_STAGES;
  return type === 'feature' ? FEATURE_STAGES : BUG_STAGES;
}

export function isStageOf(type: RoomType, stage: string): stage is Stage {
  return (stagesFor(type) as readonly string[]).includes(stage);
}

export function nextStage(type: RoomType, stage: Stage): Stage | undefined {
  const list = stagesFor(type);
  const i = list.indexOf(stage);
  return i >= 0 ? list[i + 1] : undefined;
}
