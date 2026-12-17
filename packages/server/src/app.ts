import type { FastifyInstance } from 'fastify';
import { DEFAULT_LIMITS, offlineAfterMs, type Config, type Limits } from './config.js';
import { MemoryEventBus } from './infra/events/memory-event-bus.js';
import { BackupScheduler } from './infra/backup-scheduler.js';
import { openSqliteRepository } from './infra/db/sqlite-repository.js';
import { HubMetrics } from './infra/hub-metrics.js';
import { Access } from './services/access.js';
import { AuthSeen } from './services/auth-seen.js';
import { BoardService } from './services/board-service.js';
import { ContextMeter } from './services/context-meter.js';
import { DeliveryService } from './services/delivery-service.js';
import { DeployCheck } from './services/deploy-check.js';
import { IncidentMonitor } from './services/incident-monitor.js';
import { HUB_VERSION } from './version.js';
import { logEvent } from './infra/log.js';
import { FeedbackService } from './services/feedback-service.js';
import { KnowledgeService } from './services/knowledge-service.js';
import { Lifecycle } from './services/lifecycle.js';
import { MessageService } from './services/message-service.js';
import { NextActions } from './services/next-action.js';
import { Questions } from './services/questions.js';
import {
  systemClock,
  type AuthProvider,
  type Clock,
  type EventBus,
  type Repository,
} from './services/ports.js';
import { ReplyTokens } from './services/reply-tokens.js';
import { RoomService } from './services/room-service.js';
import { StageService } from './services/stage-service.js';
import { Thread } from './services/thread.js';
import { WaitCoordinator } from './services/wait-coordinator.js';
import { defaultSkillRoot, loadSkillDistribution } from './skill/distribution.js';
import { buildHttpServer } from './transports/http/server.js';

/** Time for written responses to leave the socket before connections are closed. */
const FLUSH_GRACE_MS = 100;

export interface Services {
  repo: Repository;
  bus: EventBus;
  access: Access;
  rooms: RoomService;
  messages: MessageService;
  board: BoardService;
  stages: StageService;
  questions: Questions;
  thread: Thread;
  waits: WaitCoordinator;
  feedback: FeedbackService;
  incidents: IncidentMonitor;
  deliveries: DeliveryService;
  knowledge: KnowledgeService;
  nextActions: NextActions;
  /** Content handed to each member since it joined, for next_action rotate (design 12.5). */
  meter: ContextMeter;
  /** Draining state and in-flight calls for graceful restarts (design 9.3). */
  lifecycle: Lifecycle;
  deployCheck: DeployCheck;
  /** Prometheus metrics registry (design 12.6). */
  metrics: HubMetrics;
  /** MCP sessions by how they authenticated, for the auth transition (design 11.4). */
  authSeen: AuthSeen;
}

export interface ServiceOptions {
  dbPath: string;
  waitMaxSeconds: number;
  heartbeatSeconds: number;
  msgBatchMaxChars?: number;
  /** Override the 30-minute idle pause (tests). */
  idlePauseMs?: number;
  /** Idle pause while a question waits for a human; default 8 hours (design 9.2). */
  humanWaitMs?: number;
  limits?: Partial<Limits>;
  /** Feedback reports per user per hour; default 20 (design 7.3). */
  feedbackPerHour?: number;
  /** Current skill version; when set, room_join/room_create flag outdated local skills. */
  skillVersion?: string;
  /** No msg_wait or request for this long shows an agent as idle; default 10 minutes. */
  idleAfterMs?: number;
  /** An empty msg_wait result not followed by a call for this long shows idle; default 2 minutes. */
  quietIdleMs?: number;
  /** Content characters before next_action says rotate; 0 disables; default 150000 (design 12.5). */
  rotateChars?: number;
}

export function createServices(config: ServiceOptions, clock: Clock = systemClock): Services {
  const repo = openSqliteRepository(config.dbPath);
  repo.expireApprovals();
  const bus = new MemoryEventBus();
  const thread = new Thread(repo, bus, clock);
  const tokens = new ReplyTokens(repo, clock);
  const limits = { ...DEFAULT_LIMITS, ...config.limits };
  const waits = new WaitCoordinator(bus, config.heartbeatSeconds * 1000, limits);
  const lifecycle = new Lifecycle();
  const deployCheck = new DeployCheck(repo, lifecycle, waits, clock);
  const access = new Access(repo, bus, clock, config.idleAfterMs, config.quietIdleMs);
  const deliveries = new DeliveryService(repo, access, thread, clock);
  const knowledge = new KnowledgeService(repo, clock);
  const meter = new ContextMeter(repo, config.rotateChars);
  const nextActions = new NextActions(repo, meter);
  const board = new BoardService(repo, access, thread, clock, deliveries);
  const questions = new Questions(repo);
  const stages = new StageService(
    repo,
    access,
    thread,
    questions,
    clock,
    config.idlePauseMs,
    config.humanWaitMs,
    deliveries,
  );
  const rooms = new RoomService(
    repo,
    bus,
    access,
    thread,
    tokens,
    board,
    questions,
    clock,
    nextActions,
    meter,
    config.skillVersion,
    (roomId, who) => stages.resumeIdleOnReturn(roomId, who),
    knowledge,
  );
  const messages = new MessageService(
    repo,
    access,
    stages,
    thread,
    tokens,
    waits,
    questions,
    config.waitMaxSeconds,
    clock,
    nextActions,
    meter,
    config.msgBatchMaxChars,
    config.skillVersion,
  );
  const feedback = new FeedbackService(repo, access, clock, config.feedbackPerHour ?? 20);
  const incidents = new IncidentMonitor(
    repo,
    access,
    questions,
    feedback,
    clock,
    messages.conflicts,
  );
  // A member going offline or leaving may complete "everyone is ready" (design 8.3).
  bus.subscribe((event) => {
    if (event.type !== 'participant.updated') return;
    void repo
      .findParticipant(event.participantId)
      .then((p) => {
        if (p?.status === 'left') incidents.forget(p.id);
        return p?.status === 'offline' || p?.status === 'left'
          ? stages.recheckReady(p.roomId)
          : undefined;
      })
      .catch(() => undefined);
  });
  const metrics = new HubMetrics();
  metrics.watchServices({ repo, bus, waits, lifecycle });
  const authSeen = new AuthSeen(repo, clock);
  return {
    repo,
    bus,
    access,
    rooms,
    messages,
    board,
    stages,
    questions,
    thread,
    waits,
    feedback,
    incidents,
    deliveries,
    knowledge,
    nextActions,
    meter,
    lifecycle,
    deployCheck,
    metrics,
    authSeen,
  };
}

export interface Hub {
  services: Services;
  http: FastifyInstance;
  /** Starts listening; resolves with the bound port. */
  listen(): Promise<number>;
  /**
   * Starts a graceful restart (design 9.3): refuses new work, answers pending msg_wait calls,
   * ends event streams and waits for in-flight calls, at most `drainSeconds`. Idempotent.
   */
  drain(): Promise<void>;
  /** Drains first when not draining yet, then closes HTTP and the database. */
  close(): Promise<void>;
}

export function createHub(config: Config, auth: AuthProvider): Hub {
  // One load serves both the /skill/ routes and the skill_update check in room_join.
  const skillRoot = defaultSkillRoot();
  const skill = skillRoot ? loadSkillDistribution(skillRoot) : undefined;
  const services = createServices({
    ...config,
    humanWaitMs: config.humanWaitMinutes * 60_000,
    idleAfterMs: config.idleAfterSeconds * 1000,
    quietIdleMs: config.quietIdleSeconds * 1000,
    skillVersion: skill?.version,
  });
  // Scheduled backups of a file database (design 5.2); a :memory: database has nothing to copy.
  const backups =
    config.backupIntervalHours > 0 && config.dbPath !== ':memory:'
      ? new BackupScheduler({
          dbPath: config.dbPath,
          dir: config.backupDir,
          intervalMs: config.backupIntervalHours * 3_600_000,
          keep: config.backupKeep,
          firstDelayMs: config.backupFirstDelaySeconds * 1000,
        })
      : undefined;
  if (backups) {
    services.metrics.addCollector(() => {
      const age = backups.ageSeconds();
      const failures = {
        name: 'agentcowork_backup_prune_failures',
        help: 'Old backup files that could not be deleted since the hub started (disk may fill up).',
        value: backups.pruneFailures(),
      };
      return age === undefined
        ? [failures]
        : [
            {
              name: 'agentcowork_backup_age_seconds',
              help: 'Seconds since the newest scheduled backup.',
              value: age,
            },
            failures,
          ];
    });
  }
  const http = buildHttpServer(services, auth, {
    skill,
    webRoot: config.webRoot,
    limits: config.limits,
    authMode: config.auth,
    metricsToken: config.metricsToken,
    publicUrl: config.publicUrl,
    backups,
  });
  let sweep: Promise<void> | undefined;
  const janitor = setInterval(() => {
    if (services.lifecycle.draining) return;
    sweep ??= services.incidents.sweep().finally(() => {
      sweep = undefined;
    });
    services.stages.pauseIdleRooms().catch(() => logEvent('janitor_failed', { job: 'pause_idle' }));
    // No request and no wait ending for the offline period: the agent is gone (design 9.1).
    services.access
      .markStale(offlineAfterMs(config), (id) => services.messages.isWaiting(id))
      .catch(() => logEvent('janitor_failed', { job: 'offline' }));
    // Agents turn idle by time alone; tell the Web (design 9.1).
    services.access
      .announceIdle()
      .catch(() => logEvent('janitor_failed', { job: 'announce_idle' }));
  }, 60_000);
  janitor.unref();
  let draining: Promise<void> | undefined;
  const drain = () => {
    draining ??= (async () => {
      const { lifecycle, waits } = services;
      const deadline = Date.now() + config.drainSeconds * 1000;
      // Order matters: refuse new work and end streams, settle the waits (their callers still
      // build and write a normal result), then wait until every response has been written.
      logEvent('hub_draining', {
        version: HUB_VERSION,
        in_flight_calls: lifecycle.inFlightCalls,
        pending_waits: waits.waiterCount(),
      });
      lifecycle.start();
      waits.restart();
      const quiet = await lifecycle.idle(deadline - Date.now());
      // Let the last responses leave the socket before connections are cut.
      if (quiet) await new Promise((r) => setTimeout(r, FLUSH_GRACE_MS));
      logEvent('hub_drained', {
        version: HUB_VERSION,
        completed: quiet,
        ms: Date.now() - (lifecycle.drainStartedAt ?? Date.now()),
      });
    })();
    return draining;
  };
  return {
    services,
    http,
    async listen() {
      await http.listen({ port: config.port, host: config.bind });
      logEvent('hub_listening', { version: HUB_VERSION });
      backups?.start();
      const addr = http.server.address();
      return typeof addr === 'object' && addr ? addr.port : config.port;
    },
    drain,
    async close() {
      await drain();
      clearInterval(janitor);
      backups?.stop();
      services.waits.dispose();
      // Streams that outlived the deadline would hold close() open.
      http.server.closeAllConnections();
      await http.close();
      await sweep;
      await backups?.idle();
      await services.repo.close();
      logEvent('hub_stopped', { version: HUB_VERSION });
    },
  };
}
