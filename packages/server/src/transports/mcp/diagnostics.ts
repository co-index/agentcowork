import { randomUUID } from 'node:crypto';
import { ERROR_CODES } from '@agentcowork/shared';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Services } from '../../app.js';
import { logEvent } from '../../infra/log.js';
import { sha256 } from '../../services/ids.js';
import { HUB_VERSION } from '../../version.js';
import type { SessionHooks } from './tools.js';

/** Only the fixed application error vocabulary can become a log field or metric label. */
export function errorCodeOf(result: CallToolResult): string {
  const first = result.content[0];
  if (first?.type !== 'text') return 'error';
  try {
    const { error } = JSON.parse(first.text);
    return ERROR_CODES.includes(error) ? error : 'error';
  } catch {
    return 'error';
  }
}

const LIFECYCLE = new Set([
  'room_create',
  'room_join',
  'room_leave',
  'stage_set',
  'host_transfer',
  'member_remove',
  'delivery_report',
]);

/** Join results are trusted, unlike an arbitrary participant_id in a failed request. */
export class ToolDiagnostics {
  private readonly joined = new WeakMap<object, { id: string; resumed: boolean }>();

  constructor(
    private services: Services,
    private hooks: SessionHooks,
  ) {}

  join(args: object, id: string, resumed: boolean): void {
    this.joined.set(args, { id, resumed });
  }

  async record(
    tool: string,
    args: { participant_id?: string; room?: string },
    outcome: string,
    seconds: number,
  ): Promise<void> {
    const diagnosticId = randomUUID();
    try {
      const join = this.joined.get(args);
      const driven = new Set(this.hooks.driven());
      let memberId = join?.id;
      if (!memberId && args.participant_id && driven.has(args.participant_id))
        memberId = args.participant_id;
      // A read without an explicit seat must not be charged to the wrong room.
      if (
        !memberId &&
        !args.participant_id &&
        args.room &&
        driven.size === 1 &&
        (tool === 'msg_list' || tool === 'board_get')
      ) {
        const [only] = driven;
        if (only && (await this.hooks.owns(args.room, only))) memberId = only;
      }
      if (
        !memberId &&
        args.participant_id &&
        args.room &&
        (outcome === 'exception' || outcome === 'STALE_CONTEXT' || outcome === 'TOKEN_INVALID')
      ) {
        if (await this.hooks.owns(args.room, args.participant_id)) memberId = args.participant_id;
      }
      const ms = Math.round(seconds * 1000);
      if (
        outcome !== 'ok' ||
        LIFECYCLE.has(tool) ||
        (tool !== 'msg_wait' && ms >= 2000) ||
        process.env.AGENTCOWORK_LOG === 'debug'
      ) {
        logEvent('mcp_call', {
          event_id: diagnosticId,
          connection: this.hooks.connection,
          tool,
          outcome,
          ms,
          hub_version: HUB_VERSION,
          ...(memberId && { seat: sha256(memberId).slice(0, 16) }),
          ...(join && { resumed: join.resumed }),
        });
      }
      if (!memberId || this.services.lifecycle.draining || tool === 'feedback_submit') return;
      if (tool === 'room_leave' && outcome === 'ok') {
        this.services.incidents.forget(memberId);
        return;
      }
      await this.services.incidents.observe({
        memberId,
        tool,
        outcome,
        connection: this.hooks.connection,
        resumedSeat: join?.resumed,
        diagnosticId,
      });
    } catch {
      logEvent('diagnostic_failed', { event_id: diagnosticId, tool });
    }
  }
}
