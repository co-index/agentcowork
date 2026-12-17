import type { FastifyInstance, FastifyRequest } from 'fastify';
import { HUB_PLACEHOLDER, type SkillDistribution } from '../../skill/distribution.js';

/**
 * Public, read-only download of the agent skill (design 12.2). The loader decides what exists;
 * this only maps routes to its outputs. Nothing here is secret: behaviour rules and helper scripts.
 */
export function registerSkillRoutes(
  app: FastifyInstance,
  skill: SkillDistribution | undefined,
  /** True while the hub drains for a restart (design 9.3). */
  draining: () => boolean = () => false,
) {
  if (!skill) return;
  const send = (reply: import('fastify').FastifyReply, body: string, type: string) =>
    reply.header('content-type', type).header('cache-control', 'no-cache').send(body);

  // keep-alive.sh probes this path: a 503 while draining makes it wait for the new process
  // instead of telling the member the hub is fine (design 9.3).
  app.get('/skill/version', async (_req, reply) =>
    draining()
      ? reply.code(503).header('Retry-After', '10').send({ draining: true })
      : send(reply, JSON.stringify({ version: skill.version }), 'application/json; charset=utf-8'),
  );
  for (const [path, asset] of skill.assets) {
    if (path === 'setup.md') continue;
    app.get(`/skill/${path}`, async (_req, reply) => send(reply, asset.body, asset.contentType));
  }

  // Setup guide an agent reads and follows ("read <hub>/setup.md and install AgentCowork"),
  // with this hub's address filled in. /setup.md is the short form to type.
  const setup = skill.assets.get('setup.md');
  if (setup) {
    const serve = async (req: FastifyRequest, reply: import('fastify').FastifyReply) =>
      send(reply, setup.body.split(HUB_PLACEHOLDER).join(publicOrigin(req)), setup.contentType);
    app.get('/skill/setup.md', serve);
    app.get('/setup.md', serve);
  }
}

/**
 * The address the client used, behind a TLS-terminating proxy too. Only well-formed hosts are
 * used: the result ends up in commands an agent runs.
 */
export function publicOrigin(req: FastifyRequest): string {
  const first = (v: string | string[] | undefined) =>
    (Array.isArray(v) ? v[0] : v)?.split(',')[0]?.trim();
  const proto = first(req.headers['x-forwarded-proto']) === 'https' ? 'https' : req.protocol;
  const host = first(req.headers['x-forwarded-host']) || req.headers.host || '';
  const safe = /^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(host) ? host : 'localhost';
  return `${proto === 'https' ? 'https' : 'http'}://${safe}`;
}
