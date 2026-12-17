import { Metrics } from './metrics.js';
import type { Lifecycle } from '../services/lifecycle.js';
import type { EventBus, Repository } from '../services/ports.js';
import type { WaitCoordinator } from '../services/wait-coordinator.js';

/** The hub's metrics (design 12.6): instruments recorded by the transports, plus service gauges. */
export class HubMetrics extends Metrics {
  readonly toolCalls = this.counter(
    'agentcowork_mcp_tool_calls_total',
    'MCP tool calls by tool and outcome (ok, or the error code).',
  );
  /** Everything except msg_wait: a wait that lasts minutes would drown these. */
  readonly toolDuration = this.histogram(
    'agentcowork_mcp_tool_duration_seconds',
    'Duration of MCP tool calls other than msg_wait.',
  );
  readonly waitDuration = this.histogram(
    'agentcowork_msg_wait_duration_seconds',
    'Duration of msg_wait calls (they block on purpose).',
  );
  readonly messagesPosted = this.counter(
    'agentcowork_messages_posted_total',
    'Messages stored, by sender type (agent, human, system).',
  );
  readonly slowCalls = this.counter(
    'agentcowork_slow_calls_total',
    'MCP calls that took longer than the longest msg_wait plus slack.',
  );
  readonly sessionsStarted = this.counter(
    'agentcowork_mcp_sessions_started_total',
    'MCP sessions opened or resumed, by authentication (anonymous or token under AGENTCOWORK_AUTH=optional, else n/a).',
  );

  /** Wires the gauges that read service state and the counters fed by the event bus. */
  watchServices(s: {
    repo: Repository;
    bus: EventBus;
    waits: WaitCoordinator;
    lifecycle: Lifecycle;
  }): void {
    s.bus.subscribe((event) => {
      if (event.type === 'message.created') {
        this.messagesPosted.inc({ sender: event.message.senderType });
      }
    });
    this.addCollector(async () => {
      const rooms = await s.repo.listRooms(['open', 'paused', 'closed']);
      const byStatus: Record<string, number> = { open: 0, paused: 0, closed: 0 };
      for (const r of rooms) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
      let online = 0;
      for (const r of rooms) {
        if (r.status === 'closed') continue;
        const members = await s.repo.listParticipants(r.id);
        online += members.filter((m) => m.status === 'online' || m.status === 'waiting').length;
      }
      return [
        ...Object.entries(byStatus).map(([status, value]) => ({
          name: 'agentcowork_rooms',
          help: 'Rooms by status.',
          labels: { status },
          value,
        })),
        {
          name: 'agentcowork_participants_online',
          help: 'Members online or waiting in open and paused rooms.',
          value: online,
        },
      ];
    });
    this.addCollector(() => [
      {
        name: 'agentcowork_msg_wait_pending',
        help: 'msg_wait calls currently suspended.',
        value: s.waits.waiterCount(),
      },
      {
        name: 'agentcowork_calls_in_flight',
        help: 'MCP calls in flight other than msg_wait.',
        value: s.lifecycle.inFlightCalls,
      },
      {
        name: 'agentcowork_draining',
        help: '1 while the hub drains for a restart.',
        value: s.lifecycle.draining ? 1 : 0,
      },
    ]);
  }
}
