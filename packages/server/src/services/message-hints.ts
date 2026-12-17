import {
  BROADCAST,
  mentions,
  type Message,
  type Participant,
  type Room,
} from '../domain/models.js';
import { formatDuration } from '../domain/stages.js';
import { QUOTE_REASON_MAX, quoteUntrusted } from '../security/untrusted.js';
import type { PendingQuestion } from './questions.js';
import { stageGuidance } from './rules.js';
import { describeHumanWait, type StageService } from './stage-service.js';
import type { Batch } from './message-reader.js';

/** Added to msg_wait when next_action is rotate (design 12.5). */
export const ROTATE_HINT =
  'Your context is nearly full (next_action rotate). Write what you know that is not yet on the board into ' +
  'context.<handle> / plan.<handle>, then return "rotate" with a handoff note; your main agent restarts you ' +
  'with the same participant_id.';
export const RESTART_NEXT_ACTION =
  'The hub is restarting for an update: call msg_wait again in a few seconds.';

export const RULES_CHANGED_HINT =
  'The hub updated the room rules since you joined: "rules" in this result replaces the rules you ' +
  'had, and where it differs from your local skill files (member.md), follow "rules".';

export function joinHints(...parts: (string | undefined)[]): string | undefined {
  const text = parts.filter(Boolean).join(' ');
  return text || undefined;
}

/** The guidance text of a msg_wait result: what the agent should do next, if anything. */
export function waitHint(
  stages: StageService,
  room: Room,
  participant: Participant,
  others: Message[],
  batch: Batch,
  timedOut: boolean,
  forHumans: PendingQuestion[],
): string | undefined {
  if (participant.listenerLease?.state === 'guardian') {
    if (
      room.status === 'closed' ||
      room.status === 'archived' ||
      room.stage === 'done' ||
      (room.status === 'paused' && !stages.isIdlePaused(room))
    )
      return 'Guardian: notify the primary and stop, without room_leave.';
    return 'Guardian: privately notify the primary of mentions, blockers, stage and board changes. Only answer confirmed facts; keep waiting with guard_token.';
  }
  if (room.status === 'paused') {
    const reason = quoteUntrusted(
      stages.pauseReason(room) ?? 'waiting for a human',
      QUOTE_REASON_MAX,
    );
    if (stages.isIdlePaused(room)) {
      return (
        `Room is paused for inactivity (${reason}). Do not stop: keep calling msg_wait with ` +
        `after_seq=${batch.seenSeq} (only_when_mentioned=true is fine). Posting, or anyone else ` +
        'speaking, resumes the room.'
      );
    }
    return `Room is paused (${reason}). Stop calling msg_wait and report to your local user.`;
  }
  if (room.status !== 'open')
    return `Room is ${room.status}. Call room_leave and report to your user.`;
  if (room.stage === 'done') return stageGuidance(room.type, 'done');
  const mentioned = others
    .filter((m) => m.senderType !== 'system' && mentions(m, participant))
    .map((m) => m.seq);
  if (mentioned.length) return `You were mentioned in seq ${mentioned.join(', ')}; please answer.`;
  if (others.some((m) => m.senderType === 'human')) return 'A human spoke; read it carefully.';
  if (others.some((m) => m.senderType === 'system' && m.mentions.includes(BROADCAST))) {
    return `Stage is "${room.stage}". ${stageGuidance(room.type, room.stage)}`;
  }
  if (batch.hasMore)
    return `More messages pending; call msg_wait again with after_seq=${batch.seenSeq}.`;
  if (timedOut && others.length === 0 && forHumans.length > 0) {
    return (
      `Waiting for a human to answer ${describeHumanWait(forHumans)} on the Web. The room stays ` +
      `open (it pauses after ${formatDuration(stages.humanWaitMs)} without messages). ` +
      `Keep calling msg_wait with after_seq=${batch.seenSeq}; only_when_mentioned=true is fine, ` +
      'a human speaking still wakes you. Do not stop. If a question no longer needs an answer, ' +
      'its asker or the host closes it by replying with reply_to_seq set to its seq.'
    );
  }
  if (timedOut && others.length === 0) {
    return `No new messages. Call msg_wait again with after_seq=${batch.seenSeq}.`;
  }
  return undefined;
}
