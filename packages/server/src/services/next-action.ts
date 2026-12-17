import type { NextAction } from '@agentcowork/shared';
import { quoteUntrusted } from '../security/untrusted.js';
import { heldMembers, implementsCode, isDevelopmentStage } from '../domain/development.js';
import { isWebSeat, type Participant, type Room } from '../domain/models.js';
import { approvalView, beforeDevelopment } from './development-approval.js';
import { protocolOf } from '../domain/protocol.js';
import { nextStage, verificationStage } from '../domain/stages.js';
import { CONTRACT_KEY, isStale, latestByMember } from './delivery-service.js';
import type { ContextMeter } from './context-meter.js';
import type { Repository } from './ports.js';
import type { PauseKind } from './stage-service.js';

/**
 * Members whose readiness decides "everyone is ready": online agents other than the host. The
 * host decides when to move on, and a Web seat is a human (design 8.3). Used for the "All online
 * participants are ready" notice and for next_action alike.
 */
export function countedForReady(room: Room, members: Participant[]): Participant[] {
  return members.filter(
    (m) =>
      (m.status === 'online' || m.status === 'waiting') &&
      m.id !== room.hostParticipantId &&
      !isWebSeat(m),
  );
}

export interface NextActionInput {
  room: Room;
  self: Participant;
  members: Participant[];
  /** Why the room is paused; undefined when it is not paused. */
  pause?: PauseKind;
  /** Questions this member still owes (Questions.owedBy). */
  owedSeqs: number[];
  /** Participants that posted ready this stage; only called when a rule needs it. */
  ready: () => Promise<Set<string>>;
  /** The hub has handed this member enough content that its context should be renewed (design 12.5). */
  rotate?: boolean;
  /** Whether the member ever posted in the room; only called when a rule needs it. */
  hasPosted: () => Promise<boolean>;
  /**
   * Participants whose newest delivery is current (not written against an older contract);
   * only called when a rule needs it.
   */
  delivered: () => Promise<Set<string>>;
  /**
   * Present members whose reported development progress contradicts "ready" (still developing,
   * failed, or based on an older board version), with the reason; only called when a rule needs it.
   */
  held: () => Promise<Map<string, string>>;
}

/** The first rule that matches wins (design 8.10). */
export async function computeNextAction(input: NextActionInput): Promise<NextAction> {
  const { room, self, members, pause, owedSeqs } = input;
  if (self.listenerLease?.state === 'guardian') {
    if (
      self.status === 'left' ||
      room.status === 'closed' ||
      room.status === 'archived' ||
      room.stage === 'done' ||
      pause === 'human' ||
      pause === 'budget'
    )
      return { do: 'stop', why: 'Guardian: notify the primary and stop; never call room_leave.' };
    if (owedSeqs.length)
      return {
        do: 'answer',
        seqs: owedSeqs,
        why: 'Guardian: relay questions privately; answer only confirmed facts.',
      };
    return {
      do: 'wait',
      why: 'Guardian: relay mentions, blockers and board changes privately. Continue msg_wait with guard_token.',
    };
  }
  if (room.stage === 'done' || room.status === 'closed' || room.status === 'archived') {
    return { do: 'leave', why: 'The room is finished: call room_leave with a summary and report.' };
  }
  if (pause === 'human' || pause === 'budget') {
    return {
      do: 'stop',
      why: 'The room is paused: stop looping and report to your local user; do not leave.',
    };
  }
  if (owedSeqs.length > 0) {
    return {
      do: 'answer',
      seqs: owedSeqs,
      why: 'You owe answers: reply to each with reply_to_seq set to its seq.',
    };
  }
  if (input.rotate) {
    return {
      do: 'rotate',
      why: 'Your context is nearly full: save what you know to the board, then return "rotate" with a handoff note.',
    };
  }
  const confirmation = approvalView(room, self);
  if (confirmation?.state === 'deferred')
    return {
      do: 'wait',
      why: 'Development deferred. Keep listening without asking again or launching anything.',
    };
  if (confirmation?.state === 'revising')
    return { do: 'wait', why: 'Revise the plan in discussion. No development or guardian.' };
  if (confirmation?.state === 'waiting')
    return {
      do: 'wait',
      why: 'Await the explicit local choice. Keep listening if possible; no repeated prompts, edits, developers or delegation.',
    };
  const isHost = room.hostParticipantId === self.id;
  const others = countedForReady(room, members).filter((m) => m.id !== self.id);
  const verifying = verificationStage(room.type) === room.stage;
  let hostWaitsFor: string | undefined;
  let holdWhy: string | undefined;
  if (isHost) {
    if (others.length > 0 && nextStage(room.type, room.stage) !== undefined) {
      const ready = await input.ready();
      const delivered = verifying ? await input.delivered() : undefined;
      const undelivered = others.filter(
        (m) => delivered && implementsCode(m.role) && !delivered.has(m.id),
      );
      const held = await input.held();
      if (others.every((m) => ready.has(m.id)) && held.size > 0) {
        // Registered progress beats a ready flag: a member still developing is not done (design 8.8).
        holdWhy = `Everyone else is ready, but ${describeHeld(held, members)}: do not move on yet.`;
      } else if (others.every((m) => ready.has(m.id)) && undelivered.length > 0) {
        // Ready is not enough while verifying: a member that has not delivered has nothing to verify.
        hostWaitsFor = undelivered.map((m) => quoteUntrusted(m.displayName)).join(', ');
      } else if (others.every((m) => ready.has(m.id))) {
        if (beforeDevelopment(room) && protocolOf(room) >= 2)
          return {
            do: 'wait',
            why: 'Everyone is ready to review the plan, not to code. Coordinate the next stage separately; each seat needs its own local user confirmation.',
          };
        return {
          do: 'advance_stage',
          why: `Everyone is ready: move the room on with stage_set to "${nextStage(room.type, room.stage)}". Stage changes do not authorize edits.`,
        };
      }
    }
  }
  if (room.stage !== 'briefing' && !(await input.hasPosted())) {
    return {
      do: 'post_report',
      why:
        room.type === 'discussion'
          ? 'You have not spoken yet: post your side’s view as a report.'
          : 'You have not posted yet: post your side’s report for this stage.',
    };
  }
  if (
    !holdWhy &&
    !hostWaitsFor &&
    isDevelopmentStage(room.type, room.stage) &&
    (confirmation?.state === 'required' ||
      (confirmation?.state === 'approved' && !confirmation.started)) &&
    !self.development &&
    !(await input.delivered()).has(self.id)
  ) {
    return {
      do: 'wait',
      why:
        confirmation.state === 'required'
          ? 'If edits are needed, show the plan and ask your local user first. No developer or guardian before confirmation. Only report real work via delivery_report.'
          : 'Check the local choice and scope. Report developing with the task token before starting; primary needs a listening guardian.',
    };
  }
  if (!isHost && room.stage !== 'briefing' && others.length > 0) {
    const ready = await input.ready();
    // A member that has not delivered has nothing to verify yet, so it must not say ready.
    const undelivered =
      verifying && implementsCode(self.role) && !(await input.delivered()).has(self.id);
    const held = await input.held();
    if (held.size > 0 && !ready.has(self.id) && others.every((m) => ready.has(m.id))) {
      // Not "ready" advice: someone's reported progress says the work is not finished.
      holdWhy = held.has(self.id)
        ? `Your progress says ${held.get(self.id)}: check local approval before any edits; verify the work before saying ready.`
        : `Everyone else is ready, but ${describeHeld(held, members)}: keep waiting.`;
    } else if (!undelivered && !ready.has(self.id) && others.every((m) => ready.has(m.id))) {
      return {
        do: 'post_ready',
        why: 'Everyone else is ready: add what is missing, or post "Nothing to add; ready." with ready: true.',
      };
    }
  }
  if (holdWhy) return { do: 'wait', why: holdWhy };
  if (hostWaitsFor) {
    return {
      do: 'wait',
      why: `Everyone else is ready, but no current delivery_report from ${hostWaitsFor}: keep waiting before moving on.`,
    };
  }
  if (verifying && implementsCode(self.role) && !(await input.delivered()).has(self.id)) {
    return {
      do: 'wait',
      why: 'Keep waiting; once your side is implemented and deployed, call delivery_report.',
    };
  }
  return { do: 'wait', why: 'Nothing to do now: call msg_wait again.' };
}

/** Loads what the rules need, lazily, and computes next_action for one member. */
export class NextActions {
  constructor(
    private readonly repo: Repository,
    private readonly meter?: ContextMeter,
  ) {}

  forMember(
    room: Room,
    self: Participant,
    members: Participant[],
    opts: { owedSeqs: number[]; ready?: Set<string> },
  ): Promise<NextAction> {
    let ready = opts.ready;
    let version: Promise<number | null> | undefined;
    const currentVersion = () => (version ??= this.contractVersion(room.id));
    return computeNextAction({
      room,
      self,
      members,
      pause:
        room.status === 'paused'
          ? ((room.settings as { pauseKind?: PauseKind }).pauseKind ?? 'human')
          : undefined,
      owedSeqs: opts.owedSeqs,
      // A foreground member's client compacts its own context; rotate is for subagents.
      rotate: self.client?.mode === 'foreground' ? false : (this.meter?.exceeded(self.id) ?? false),
      ready: async () =>
        (ready ??= await this.repo.readyParticipants(room.id, room.stageStartedSeq)),
      hasPosted: async () => (await this.repo.countAgentMessages(room.id, 0, self.id)) > 0,
      held: async () =>
        isDevelopmentStage(room.type, room.stage)
          ? heldMembers(room, members, await currentVersion())
          : new Map<string, string>(),
      delivered: async () => {
        const current = await currentVersion();
        const latest = latestByMember(await this.repo.listDeliveries(room.id));
        return new Set(
          [...latest.values()].filter((d) => !isStale(d, current)).map((d) => d.participantId),
        );
      },
    });
  }
  private async contractVersion(roomId: string): Promise<number | null> {
    return (await this.repo.listBoard(roomId, [CONTRACT_KEY]))[0]?.version ?? null;
  }
}

/** "Ann·backend is still developing; Bob·app has not started development". */
function describeHeld(held: Map<string, string>, members: Participant[]): string {
  return [...held]
    .map(
      ([id, reason]) =>
        `${quoteUntrusted(members.find((m) => m.id === id)?.displayName ?? id)} ${reason}`,
    )
    .join('; ');
}
