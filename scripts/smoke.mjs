#!/usr/bin/env node
// Smoke test for a running AgentCowork hub (design 5.5): health, version, then a throwaway
// discussion room driven by two MCP clients. It always closes the room it created.
//
//   node scripts/smoke.mjs --hub http://127.0.0.1:7420 [--token <token>] [--allow-missing-version]
//
// --allow-missing-version: GET /api/version may be 404 (checking a release older than 0.5.0).
// Exit code 0 when every step passed, 1 otherwise.
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    hub: { type: 'string' },
    token: { type: 'string' },
    'allow-missing-version': { type: 'boolean', default: false },
  },
});
if (!values.hub) {
  console.error(
    'usage: node scripts/smoke.mjs --hub <url> [--token <token>] [--allow-missing-version]',
  );
  process.exit(2);
}
const hub = values.hub.replace(/\/+$/, '');
const token = values.token ?? process.env.AGENTCOWORK_TOKEN;
const authHeaders = token ? { authorization: `Bearer ${token}` } : {};

// The MCP SDK lives in packages/server (a dependency of the repo, nothing extra to install).
const requireFromServer = createRequire(
  new URL('../packages/server/package.json', import.meta.url),
);
const sdk = async (path) =>
  import(pathToFileURL(requireFromServer.resolve(`@modelcontextprotocol/sdk/${path}`)).href);
const { Client } = await sdk('client/index.js');
const { StreamableHTTPClientTransport } = await sdk('client/streamableHttp.js');

let failed = 0;
async function step(name, fn) {
  try {
    const note = await fn();
    console.log(`PASS  ${name}${note ? `  (${note})` : ''}`);
    return true;
  } catch (err) {
    failed++;
    console.log(`FAIL  ${name}: ${err instanceof Error ? err.message : err}`);
    return false;
  }
}
const check = (cond, message) => {
  if (!cond) throw new Error(message);
};

async function connect(name) {
  const client = new Client({ name, version: '0.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${hub}/mcp`), {
      requestInit: { headers: authHeaders },
    }),
  );
  return client;
}
async function tool(client, name, args) {
  const res = await client.callTool({ name, arguments: args });
  const body = JSON.parse(res.content[0].text);
  if (body.error) throw new Error(`${name} -> ${body.error}: ${body.message ?? ''}`);
  return body;
}

const clients = [];
let slug;
try {
  await step('GET /healthz', async () => {
    const res = await fetch(`${hub}/healthz`);
    check(res.ok, `HTTP ${res.status}`);
    const body = await res.json();
    check(body.ok === true, 'ok is not true');
    return body.version ? `version ${body.version}` : 'no version field';
  });

  await step('GET /api/version', async () => {
    const res = await fetch(`${hub}/api/version`, { headers: authHeaders });
    if (res.status === 404 && values['allow-missing-version']) {
      return 'not available on this release, allowed';
    }
    check(res.ok, `HTTP ${res.status}`);
    const body = await res.json();
    for (const key of [
      'version',
      'skill_version',
      'protocol_version',
      'rules_version',
      'schema_version',
    ]) {
      check(key in body, `missing field ${key}`);
    }
    return `version ${body.version}, schema ${body.schema_version}${body.commit ? `, commit ${body.commit}` : ''}`;
  });

  let a, b, created, joined;
  await step('MCP connect (two clients)', async () => {
    a = await connect('smoke-a');
    clients.push(a);
    b = await connect('smoke-b');
    clients.push(b);
  });
  if (a && b) {
    const ok = await step('room_create (discussion room)', async () => {
      created = await tool(a, 'room_create', {
        title: `[smoke] ${new Date().toISOString()}`,
        type: 'discussion',
        requirement: 'Smoke test: this room is closed right after the run.',
        role: 'backend',
        owner: 'smoke',
        client: { name: 'smoke' },
      });
      slug = created.room.slug;
      check(slug && created.participant_id, 'no slug or participant_id');
      return slug;
    });
    if (ok) {
      await step('room_join (second member)', async () => {
        joined = await tool(b, 'room_join', {
          room: slug,
          role: 'frontend',
          owner: 'smoke',
          client: { name: 'smoke' },
        });
        check(joined.participant_id, 'no participant_id');
      });
    }
    if (joined) {
      await step('msg_post (second member)', async () => {
        const res = await tool(b, 'msg_post', {
          room: slug,
          participant_id: joined.participant_id,
          content: 'smoke: hello from the second member',
          kind: 'chat',
          mentions: ['backend'],
          expected_last_seq: joined.sync.current_seq,
          reply_token: joined.sync.reply_token,
        });
        check(res.seq > 0, 'no seq');
        return `seq ${res.seq}`;
      });
      await step('msg_wait (first member sees it)', async () => {
        const res = await tool(a, 'msg_wait', {
          room: slug,
          participant_id: created.participant_id,
          after_seq: created.sync.current_seq,
          timeout_seconds: 10,
        });
        check(!res.timed_out, 'timed out');
        check(
          res.messages.some((m) => String(m.content).includes('hello from the second member')),
          'the post did not arrive',
        );
        created.sync = res.sync;
        return `${res.messages.length} message(s)`;
      });
      await step('msg_post (first member)', async () => {
        const res = await tool(a, 'msg_post', {
          room: slug,
          participant_id: created.participant_id,
          content: 'smoke: hello back',
          kind: 'chat',
          expected_last_seq: created.sync.current_seq,
          reply_token: created.sync.reply_token,
        });
        check(res.seq > 0, 'no seq');
      });
      await step('board_get', async () => {
        const res = await tool(a, 'board_get', { room: slug });
        check(res.sections && typeof res.sections === 'object', 'no sections');
        return `sections: ${Object.keys(res.sections).join(', ') || 'none'}`;
      });
    }
  }
} finally {
  for (const client of clients) await client.close().catch(() => undefined);
  if (slug) {
    await step('close the smoke room (REST)', async () => {
      const res = await fetch(`${hub}/api/rooms/${encodeURIComponent(slug)}/close`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'smoke' }),
      });
      check(res.ok, `HTTP ${res.status}`);
      const room = await fetch(`${hub}/api/rooms/${encodeURIComponent(slug)}`, {
        headers: authHeaders,
      });
      const status = (await room.json()).room?.status;
      check(status === 'closed', `room status is ${status}`);
    });
  }
}

console.log(failed === 0 ? '\nSMOKE PASS' : `\nSMOKE FAIL (${failed} step(s))`);
process.exit(failed === 0 ? 0 : 1);
