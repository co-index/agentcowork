import { approvalView } from '../../services/development-approval.js';
import {
  BoardKeySchema,
  FeedbackCategorySchema,
  HumanFeedbackInput,
  HumanPostInput,
  LIMITS,
  RepoProfilePutInput,
  MsgListInput,
  RoomCreateInput,
  StageSchema,
  type PendingQuestionView,
} from '@agentcowork/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Services } from '../../app.js';
import type { AuthMode } from '../../config.js';
import type { BackupScheduler } from '../../infra/backup-scheduler.js';
import { AppError } from '../../domain/errors.js';
import { humanName, WEB_CLIENT, type Principal } from '../../domain/models.js';

/** Optional name of the person acting on the Web; flattened by humanName() before use. */
const HumanNameSchema = z.string().min(1).max(64).optional();
import { stagesFor } from '../../domain/stages.js';
import { RESTART_ADVICE, RESTART_RETRY_SECONDS } from '../../services/lifecycle.js';
import type { AuthProvider } from '../../services/ports.js';
import { owes } from '../../services/questions.js';
import { nameIndex, toMemberView, toMessageView } from '../../services/views.js';
import { versionInfo, type VersionInfo } from '../../version.js';

const STATUS_BY_CODE: Record<string, number> = {
  NOT_FOUND: 404,
  FORBIDDEN: 403,
  NOT_A_PARTICIPANT: 403,
  INVALID_ARGUMENT: 400,
  SLUG_TAKEN: 409,
  VERSION_CONFLICT: 409,
  STALE_CONTEXT: 409,
  TOKEN_INVALID: 409,
  ROOM_CLOSED: 409,
  ROOM_PAUSED: 409,
  MEMBERS_OFFLINE: 409,
  BOARD_INCOMPLETE: 409,
  LIMIT_REACHED: 429,
  TOO_MANY: 429,
  HUB_RESTARTING: 503,
};

const SSE_KEEPALIVE_MS = 15_000;

declare module 'fastify' {
  interface FastifyRequest {
    principal?: Principal;
  }
}

/**
 * REST + SSE for the Web UI (design 12). Humans read rooms and speak; agents use MCP.
 * The UI reads SSE with fetch (EventSource cannot send headers), so auth is header-only.
 */
export function registerApi(
  app: FastifyInstance,
  services: Services,
  auth: AuthProvider,
  maxEventStreams = Infinity,
  extras: {
    authMode?: AuthMode;
    backups?: BackupScheduler;
    version?: VersionInfo;
    /** AGENTCOWORK_PUBLIC_URL: the address teammates use, for invite links (design 12). */
    publicUrl?: string;
  } = {},
) {
  const streams = { open: 0, max: maxEventStreams };
  services.metrics.addCollector(() => [
    {
      name: 'agentcowork_event_streams_open',
      help: 'Web event streams (SSE) currently open.',
      value: streams.open,
    },
  ]);
  app.register(
    async (api) => {
      api.addHook('onRequest', async (req, reply) => {
        // Header only: tokens in URLs end up in proxy logs and browser history.
        const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
        const principal = await auth.authenticate(token);
        if (!principal) {
          return reply
            .code(401)
            .send({ error: 'UNAUTHORIZED', message: 'Missing or invalid token' });
        }
        req.principal = principal;
        // Writes during a restart would race the shutdown; reads and event streams still work (design 9.3).
        if (services.lifecycle.draining && req.method !== 'GET' && req.method !== 'HEAD') {
          return reply.code(503).header('Retry-After', String(RESTART_RETRY_SECONDS)).send({
            error: 'HUB_RESTARTING',
            message: RESTART_ADVICE,
            retry_after_seconds: RESTART_RETRY_SECONDS,
          });
        }
      });

      api.setErrorHandler((err, _req, reply) => {
        if (err instanceof AppError) {
          return reply
            .code(STATUS_BY_CODE[err.code] ?? 400)
            .send({ error: err.code, message: err.message, ...err.data });
        }
        if (err instanceof z.ZodError) {
          return reply.code(400).send({ error: 'INVALID_ARGUMENT', message: z.prettifyError(err) });
        }
        return reply.code(500).send({ error: 'INTERNAL', message: 'Internal error' });
      });

      // Which release this hub runs (design 5.5).
      api.get('/version', async () => ({
        ...(extras.version ?? versionInfo(undefined)),
        auth: extras.authMode ?? 'token',
        ...(extras.publicUrl ? { public_url: extras.publicUrl } : {}),
      }));

      api.get('/rooms', async () => services.rooms.list({ status: ['open', 'paused', 'closed'] }));

      // Is now a good moment to deploy? (design 9.3)
      // Additive fields: the latest backup, and how clients authenticated (design 5.2, 11.4).
      api.get('/admin/deploy-check', async () => ({
        ...(await services.deployCheck.check()),
        backup: extras.backups ? extras.backups.status() : { enabled: false },
        auth: { mode: extras.authMode ?? 'token', ...(await services.authSeen.report()) },
      }));

      // Which authentication the hub runs with; the Web shows a banner on `optional` (design 11.4).

      // Which agent tools and models members use (design 12.4).
      api.get('/clients', async () => services.rooms.clientUsage());

      api.post('/rooms', async (req, reply) => {
        const input = RoomCreateInput.parse(req.body);
        // The creator's seat is a human at a browser, not an agent (design 9.2).
        const result = await services.rooms.create(req.principal!, {
          ...input,
          client: { name: WEB_CLIENT },
        });
        return reply.code(201).send({ room: result.room, participant_id: result.participant_id });
      });

      api.get('/rooms/:room', async (req) => roomDetail(services, roomParam(req)));

      api.post('/rooms/:room/stage', async (req) => {
        const body = z
          .object({
            name: HumanNameSchema,
            stage: StageSchema,
            allow_absent: z.boolean().optional(),
            allow_incomplete: z.boolean().optional(),
          })
          .parse(req.body);
        return services.stages.setByHuman(
          req.principal!,
          roomParam(req),
          humanName(body.name),
          body.stage,
          { allowAbsent: body.allow_absent, allowIncomplete: body.allow_incomplete },
        );
      });

      api.post('/rooms/:room/pause', async (req) => {
        const body = z.object({ name: HumanNameSchema }).parse(req.body ?? {});
        return services.stages.pauseByHuman(req.principal!, roomParam(req), humanName(body.name));
      });

      api.post('/rooms/:room/resume', async (req) => {
        const body = z.object({ name: HumanNameSchema }).parse(req.body ?? {});
        return services.stages.resumeByHuman(req.principal!, roomParam(req), humanName(body.name));
      });

      api.post('/rooms/:room/close', async (req) => {
        const body = z.object({ name: HumanNameSchema }).parse(req.body ?? {});
        return services.rooms.closeByHuman(req.principal!, roomParam(req), humanName(body.name));
      });

      // A closed room comes back paused; a human resumes it once members return (design 8.5).
      api.post('/rooms/:room/reopen', async (req) => {
        const body = z.object({ name: HumanNameSchema }).parse(req.body ?? {});
        return services.rooms.reopenByHuman(req.principal!, roomParam(req), humanName(body.name));
      });

      api.post('/rooms/:room/host', async (req) => {
        const body = z
          .object({ name: HumanNameSchema, to: z.string().min(1).max(64) })
          .parse(req.body);
        return services.rooms.transferHostByHuman(
          req.principal!,
          roomParam(req),
          humanName(body.name),
          body.to,
        );
      });

      api.post('/rooms/:room/members/:participant/remove', async (req) => {
        const { participant } = req.params as { participant: string };
        const body = z.object({ name: HumanNameSchema }).parse(req.body ?? {});
        return services.rooms.removeByHuman(
          req.principal!,
          roomParam(req),
          participant,
          humanName(body.name),
        );
      });

      api.put('/rooms/:room/board/:key', async (req) => {
        const { key } = req.params as { key: string };
        const body = z
          .object({
            content: z.string().max(50_000),
            base_version: z.number().int().min(0),
          })
          .parse(req.body);
        return services.board.updateByHuman(req.principal!, roomParam(req), 'Human', {
          key: BoardKeySchema.parse(key),
          content: body.content,
          base_version: body.base_version,
        });
      });

      api.get('/rooms/:room/messages', async (req) => {
        const q = req.query as Record<string, string | undefined>;
        const input = MsgListInput.parse({
          room: roomParam(req),
          after_seq: optionalInt(q.after_seq),
          before_seq: optionalInt(q.before_seq),
          limit: optionalInt(q.limit),
        });
        return services.messages.list(input);
      });

      api.post('/rooms/:room/messages', async (req, reply) => {
        const input = HumanPostInput.parse(req.body);
        const result = await services.messages.postAsHuman(req.principal!, roomParam(req), input);
        return reply.code(201).send(result);
      });

      api.get('/rooms/:room/board/:key/history', async (req) => {
        const { key } = req.params as { key: string };
        return services.board.history(roomParam(req), key);
      });

      api.post('/feedback', async (req, reply) => {
        const result = await services.feedback.submitByHuman(
          req.principal!,
          HumanFeedbackInput.parse(req.body),
        );
        return reply.code(201).send(result);
      });

      api.get('/feedback', async (req) => {
        const q = z
          .object({
            status: z.enum(['open', 'fixed', 'resolved', 'wontfix', 'all']).default('open'),
            category: FeedbackCategorySchema.optional(),
            source: z.enum(['hub', 'agent', 'human']).optional(),
          })
          .parse(req.query);
        return services.feedback.list({
          status: q.status === 'all' ? undefined : q.status,
          category: q.category,
          source: q.source,
        });
      });

      api.patch('/feedback/:id', async (req) => {
        const { id } = req.params as { id: string };
        const body = z
          .object({
            status: z.enum(['open', 'fixed', 'resolved', 'wontfix']),
            note: z.string().max(2000).optional(),
            fixed_in: z
              .string()
              .regex(/^\d+\.\d+\.\d+$/)
              .optional(),
          })
          .parse(req.body);
        return services.feedback.update(id, body);
      });

      api.get('/search', async (req) => {
        const q = z
          .object({ q: z.string().default(''), limit: z.coerce.number().int().min(1).optional() })
          .parse(req.query);
        return {
          hits: await services.knowledge.searchHits(
            q.q,
            Math.min(q.limit ?? 20, LIMITS.searchLimitMax),
          ),
        };
      });

      api.get('/repos', async () => services.knowledge.listProfiles());

      api.get('/repos/:repo', async (req) =>
        services.knowledge.getProfile((req.params as { repo: string }).repo),
      );

      api.put('/repos/:repo', async (req) =>
        services.knowledge.putByHuman(
          (req.params as { repo: string }).repo,
          RepoProfilePutInput.parse(req.body),
        ),
      );

      api.get('/rooms/:room/events', async (req, reply) =>
        streamEvents(services, req, reply, streams),
      );
    },
    { prefix: '/api' },
  );
}

async function roomDetail(services: Services, ref: string) {
  const room = await services.access.requireRoom(ref);
  const members = await services.repo.listParticipants(room.id);
  const status = await services.stages.memberStatus(room, members);
  const ready = new Map(status.map((m) => [m.participant_id, m.ready]));
  const present = members.filter((m) => m.status !== 'left');
  const names = nameIndex(members);
  const pending = await services.questions.pending(room.id);
  return {
    room: await services.rooms.summarize(room),
    stages: stagesFor(room.type),
    pause_reason: services.stages.pauseReason(room) ?? null,
    members: await Promise.all(
      present.map(async (m) => {
        // Questions this member still owes: with an idle agent, a human should go and nudge it.
        const owed = pending.filter((q) => owes(q, m)).map((q) => q.message.seq);
        return {
          ...toMemberView(
            m,
            services.access.activity(m),
            services.access.presence(m),
            services.access.listener(m),
            approvalView(room, m),
          ),
          ready: ready.get(m.id) ?? false,
          owed_question_seqs: owed,
        };
      }),
    ),
    board: (await services.board.get({ room: room.id })).sections,
    deliveries: await services.deliveries.list(room.id),
    pending_questions: pending.map((q): PendingQuestionView => ({
      ...toMessageView(q.message, names),
      waiting_on: q.waitingOn,
      waiting_on_humans: q.waitingOnHumans,
    })),
  };
}

/** Server-sent events: `message` (a new MessageView) and `members` (presence changed). */
async function streamEvents(
  services: Services,
  req: FastifyRequest,
  reply: FastifyReply,
  streams: { open: number; max: number },
) {
  const room = await services.access.requireRoom(roomParam(req));
  if (streams.open >= streams.max) {
    throw new AppError('TOO_MANY', 'Too many open event streams on this hub; retry later');
  }
  streams.open++;
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  const send = (event: string, data: unknown) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  send('ready', { room: room.slug });

  // Serialize per-connection work so events keep their order even though lookups are async.
  let chain = Promise.resolve();
  const unsubscribe = services.bus.subscribe((event) => {
    if (event.roomId !== room.id) return;
    chain = chain
      .then(async () => {
        const members = await services.repo.listParticipants(room.id);
        if (event.type === 'message.created') {
          send('message', toMessageView(event.message, nameIndex(members)));
        } else {
          send('members', { participant_id: event.participantId });
        }
      })
      .catch(() => undefined);
  });
  const keepAlive = setInterval(() => {
    res.write(': keep-alive\n\n');
  }, SSE_KEEPALIVE_MS);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    streams.open--;
    clearInterval(keepAlive);
    unsubscribe();
  };
  // A restart ends the stream politely; clients reconnect with backoff (design 9.3).
  const offDrain = services.lifecycle.onDrain(() => {
    if (closed) return;
    send('restarting', {});
    res.end();
    close();
  });
  req.raw.on('close', () => {
    offDrain();
    close();
  });
  if (req.raw.destroyed) close();
  res.on('error', close);
}

function roomParam(req: FastifyRequest): string {
  return (req.params as { room: string }).room;
}

function optionalInt(value: string | undefined): number | undefined {
  if (value === undefined || value === '') return undefined;
  const n = Number(value);
  return Number.isInteger(n) ? n : Number.NaN;
}
