import type { JoinResult, Stage, StageSetResult, WaitResult } from '@agentcowork/shared';

const CHECK =
  'Check for unreported AgentCowork friction, including workarounds. Use feedback_submit once per real issue, even if recovered. Skip brief 503s/disconnects for automatic same-seat recovery within 120 seconds of the first Hub restart signal (HUB_RESTARTING or hub_restarting:true) with no other impact. Over 120 seconds, manual fixes or identity/data issues still count. No business content or secrets. If none, continue silently.';
const REVIEW = new Set<Stage>(['finalize', 'integrate', 'fix', 'verify', 'done']);

/** Local to one MCP connection. No changes to room state, wait cursors or stage gates. */
export class FeedbackChecks {
  private readonly stages = new Map<string, Stage>();

  joined(result: JoinResult): JoinResult {
    this.stages.set(result.participant_id, result.room.stage);
    const context = result.resumed
      ? 'On recovery, retry pending sanitized reports except normal restart recovery.'
      : 'Review setup and joining.';
    return { ...result, feedback_check: `${context} ${CHECK}` };
  }

  waited(id: string, result: WaitResult): WaitResult {
    if (result.hub_restarting) return result;
    const before = this.stages.get(id);
    this.stages.set(id, result.stage);
    if (before === undefined)
      return {
        ...result,
        feedback_check: `On reconnect retry pending sanitized reports except normal restart recovery. ${CHECK}`,
      };
    if (before === result.stage || !REVIEW.has(result.stage)) return result;
    return { ...result, feedback_check: CHECK };
  }

  advanced(id: string, result: StageSetResult): StageSetResult {
    this.stages.set(id, result.stage);
    return result.previous !== result.stage && REVIEW.has(result.stage)
      ? { ...result, feedback_check: CHECK }
      : result;
  }

  forget(id: string): void {
    this.stages.delete(id);
  }
}
