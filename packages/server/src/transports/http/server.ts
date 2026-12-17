import { randomUUID } from 'node:crypto';
import { logEvent } from '../../infra/log.js';
import { existsSync } from 'node:fs';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Services } from '../../app.js';
import { DEFAULT_LIMITS, type AuthMode, type Limits } from '../../config.js';
import type { BackupScheduler } from '../../infra/backup-scheduler.js';
import { sha256 } from '../../services/ids.js';
import { RESTART_RETRY_SECONDS } from '../../services/lifecycle.js';
import type { AuthProvider } from '../../services/ports.js';
import { registerMcpEndpoint } from '../mcp/endpoint.js';
import { registerApi } from './api.js';
import {
  defaultSkillRoot,
  loadSkillDistribution,
  type SkillDistribution,
} from '../../skill/distribution.js';
import { registerSkillRoutes } from './skill.js';
import { HUB_VERSION, versionInfo } from '../../version.js';

export interface HttpOptions {
  /** Directory with the built Web UI; skipped when missing. */
  webRoot?: string;
  /** Loaded skill served under /skill/; when absent it is loaded from `skillRoot`. */
  skill?: SkillDistribution;
  /** Directory with the agent skill; defaults to the bundled copy. */
  skillRoot?: string;
  limits?: Partial<Limits>;
  /** Authentication mode, reported to the Web UI and /metrics; default `token`. */
  authMode?: AuthMode;
  /** Bearer token for GET /metrics; without it /metrics is authenticated like /api. */
  metricsToken?: string;
  /** Base URL agents and humans reach the hub at, used in auth notices (design 11.4). */
  publicUrl?: string;
  backups?: BackupScheduler;
}

export function buildHttpServer(
  services: Services,
  auth: AuthProvider,
  opts: HttpOptions = {},
): FastifyInstance {
  const app = Fastify({
    // Never log raw paths, query strings, request IDs from callers or thrown error messages.
    logController: new Fastify.LogController({ disableRequestLogging: true }),
    requestIdHeader: false,
    genReqId: () => randomUUID(),
    logger: process.env.AGENTCOWORK_LOG
      ? {
          level: process.env.AGENTCOWORK_LOG,
          serializers: {
            req: () => ({}),
            err: () => ({ type: 'Error', message: '', stack: '' }),
            res: () => ({}),
          },
        }
      : false,
    bodyLimit: 4 * 1024 * 1024,
    // msg_wait holds requests open for minutes; never let the HTTP layer cut them.
    requestTimeout: 0,
    connectionTimeout: 0,
    forceCloseConnections: true,
  });

  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id);
  });
  app.addHook('onResponse', async (req, reply) => {
    const fields = {
      request_id: req.id,
      route: req.routeOptions.url ?? 'unmatched',
      method: req.method,
      status: reply.statusCode,
      ms: Math.round(reply.elapsedTime),
    };
    if (reply.statusCode >= 500) logEvent('http_error', fields);
    else req.log.info(fields, 'http_request');
  });
  // /ping is the default probe path on some deployment platforms; both are unauthenticated.
  // While draining they answer 503 so the platform stops routing here (design 9.3).
  for (const path of ['/healthz', '/ping']) {
    app.get(path, async (_req, reply) =>
      services.lifecycle.draining
        ? reply
            .code(503)
            .header('Retry-After', String(RESTART_RETRY_SECONDS))
            .send({ ok: false, draining: true })
        : { ok: true, version: HUB_VERSION },
    );
  }
  const limits = { ...DEFAULT_LIMITS, ...opts.limits };
  const skillRoot = opts.skillRoot ?? defaultSkillRoot();
  const skill = opts.skill ?? (skillRoot ? loadSkillDistribution(skillRoot) : undefined);
  const authMode = opts.authMode ?? 'token';
  registerMcpEndpoint(app, services, auth, limits.maxSessions, { publicUrl: opts.publicUrl });
  registerApi(app, services, auth, limits.maxEventStreams, {
    authMode,
    backups: opts.backups,
    version: versionInfo(skill?.version),
    publicUrl: opts.publicUrl,
  });

  // Prometheus scrape endpoint (design 12.6): own token if configured, else like /api; open only
  // when authentication is off. With `optional` auth a token is required: anonymous is not enough.
  app.get('/metrics', async (req, reply) => {
    const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
    let allowed: boolean;
    if (opts.metricsToken) {
      allowed = token !== undefined && sha256(token) === sha256(opts.metricsToken);
    } else if (authMode === 'none') {
      allowed = true;
    } else {
      const principal = await auth.authenticate(token);
      allowed = principal !== undefined && !principal.anonymous;
    }
    if (!allowed) {
      return reply
        .code(401)
        .header('WWW-Authenticate', 'Bearer realm="agentcowork"')
        .send({ error: 'UNAUTHORIZED', message: 'Missing or invalid token' });
    }
    return reply
      .type('text/plain; version=0.0.4; charset=utf-8')
      .send(await services.metrics.render());
  });
  registerSkillRoutes(app, skill, () => services.lifecycle.draining);

  if (opts.webRoot && existsSync(opts.webRoot)) {
    app.register(fastifyStatic, { root: opts.webRoot, wildcard: false });
    // Single-page app: unknown non-API GETs get index.html. Not for paths that look like files
    // (e.g. /install.sh): `curl <hub>/install.sh | bash` must fail instead of running the page.
    app.setNotFoundHandler((req, reply) => {
      const path = req.url.split(/[?#]/)[0] ?? '';
      if (/\.sh$/.test(path)) {
        return reply
          .code(404)
          .type('text/plain; charset=utf-8')
          .send(`Not found. The installer is at /skill/install.sh\n`);
      }
      if (
        req.method === 'GET' &&
        !path.startsWith('/api/') &&
        path !== '/metrics' &&
        !path.startsWith('/mcp') &&
        !path.startsWith('/skill/') &&
        !/\.[A-Za-z0-9]+$/.test(path)
      ) {
        return reply.sendFile('index.html');
      }
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Not found' });
    });
  }
  return app;
}
