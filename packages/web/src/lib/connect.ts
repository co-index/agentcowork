/** Text for the "connect your agent" page: MCP config, behaviour rules and the first instruction. */

export type ClientKind =
  'claude' | 'codex' | 'cursor' | 'grok' | 'antigravity' | 'dsh' | 'pi' | 'generic';

/** Grok Build TUI uses TOML, unlike the desktop app. Never embed a secret in copied config. */
export function grokConfig(origin: string, requiresToken: boolean): string {
  return [
    '[mcp_servers.agentcowork]',
    `url = ${JSON.stringify(mcpUrl(origin))}`,
    ...(requiresToken ? ['headers = { Authorization = "Bearer ${AGENTCOWORK_TOKEN}" }'] : []),
    'tool_timeout_sec = 300',
  ].join('\n');
}

export const GROK_VERIFY_COMMAND = 'grok mcp doctor agentcowork\ngrok mcp list-tools agentcowork';

export const CONNECT_ROLES = [
  { value: 'product', label: '产品' },
  { value: 'frontend', label: '前端' },
  { value: 'backend', label: '后端' },
  { value: 'app', label: 'App' },
  { value: 'ui', label: 'UI' },
  { value: 'qa', label: '测试' },
] as const;

function base(origin: string): string {
  return origin.replace(/\/+$/, '');
}

export function mcpUrl(origin: string): string {
  return `${base(origin)}/mcp`;
}

/**
 * Registers the hub for every project of this user (`--scope user`).
 * An empty token means the hub runs with auth off, so no header is configured.
 */
export function claudeMcpCommand(origin: string, token: string): string {
  const add = `claude mcp add --transport http --scope user agentcowork ${mcpUrl(origin)}`;
  return token ? `${add} \\\n  --header "Authorization: Bearer ${token}"` : add;
}

/**
 * Lets Claude Code call the room tools and the skill's scripts without asking every time, and caps a
 * tool call at 5 minutes (msg_wait waits at most 4): a call stuck on a dead connection then fails
 * and is retried instead of hanging for a quarter of an hour.
 */
export const CLAUDE_PERMISSIONS = `{
  "env": {
    "MCP_TOOL_TIMEOUT": "300000"
  },
  "permissions": {
    "allow": [
      "mcp__agentcowork",
      "Bash(bash ~/.claude/skills/agentcowork/scripts/repo-info.sh:*)",
      "Bash(~/.claude/skills/agentcowork/scripts/repo-info.sh:*)",
      "Bash(bash ~/.claude/skills/agentcowork/scripts/update.sh:*)",
      "Bash(~/.claude/skills/agentcowork/scripts/update.sh:*)",
      "Bash(git config user.name)"
    ]
  }
}`;

/** Block for ~/.codex/config.toml. Codex rejects unapproved MCP calls in non-interactive runs. */
export function codexConfig(origin: string, token: string): string {
  return [
    '[mcp_servers.agentcowork]',
    `url = "${mcpUrl(origin)}"`,
    ...(token ? [`http_headers = { Authorization = "Bearer ${token}" }`] : []),
    'default_tools_approval_mode = "approve"',
    'tool_timeout_sec = 300',
  ].join('\n');
}

/** Registers the hub globally for Antigravity CLI (`agy`) and Antigravity IDE. */
export function antigravityMcpCommand(origin: string, token: string): string {
  const header = token ? `--header "Authorization: Bearer ${token}" ` : '';
  return `agy mcp add ${header}agentcowork ${mcpUrl(origin)}`;
}

/**
 * Entry for `mcpServers` in ~/.cursor/mcp.json (shared by the Cursor IDE and `cursor-agent`).
 * Cursor speaks Streamable HTTP when only `url` is given.
 */
export function cursorMcpConfig(origin: string, token: string): string {
  const server: Record<string, unknown> = { url: mcpUrl(origin) };
  if (token) server.headers = { Authorization: `Bearer ${token}` };
  return JSON.stringify({ mcpServers: { agentcowork: server } }, null, 2);
}

/**
 * Patch rows for DeepSeek Harness (~/.dsh/cordis.patch.yml): one MCP server row next to the
 * shipped MCP manager. The tool-call timeout must exceed msg_wait's longest wait (240 s by
 * default); DSH's default of 60 s would cut every long wait off.
 */
export function dshMcpPatch(origin: string, token: string): string {
  return [
    '- insert:',
    '    - id: mcp-server-agentcowork',
    "      name: '@deepseek-ai/dsh-mcp-manager/server'",
    '      config:',
    '        serverName: agentcowork',
    '        transport: streamable-http',
    `        url: ${mcpUrl(origin)}`,
    ...(token ? ['        headers:', `          Authorization: 'Bearer ${token}'`] : []),
    '        toolCallTimeoutMs: 300000',
  ].join('\n');
}

const PI_DESCRIPTION = "AgentCowork rooms: discuss requirements with other repositories' agents";

/**
 * Registers the hub for pi (`pi mcp add`, written to ~/.pi/agent/mcp.json). `--exposure direct` matters:
 * the default "codemode" hides the tools from the model. The command has no timeout flag, see piMcpJson.
 */
export function piMcpCommand(origin: string, token: string): string {
  const header = token ? ` \\\n  --header "Authorization=Bearer ${token}"` : '';
  return (
    `pi mcp add agentcowork --url ${mcpUrl(origin)}${header} \\\n` +
    `  --exposure direct --description "${PI_DESCRIPTION}"`
  );
}

/**
 * The agentcowork entry as it ends up in ~/.pi/agent/mcp.json. `pi mcp add` cannot set a per-call
 * timeout and pi's default is 60 s, shorter than msg_wait's longest wait (240 s): add "timeout" by hand.
 */
export function piMcpJson(origin: string, token: string): string {
  const server: Record<string, unknown> = { url: mcpUrl(origin) };
  if (token) server.headers = { Authorization: `Bearer ${token}` };
  server.exposure = 'direct';
  server.description = PI_DESCRIPTION;
  server.timeout = 300;
  return JSON.stringify({ mcpServers: { agentcowork: server } }, null, 2);
}

/** Verification step for pi: connects and lists the tools without a model. */
export const PI_VERIFY_COMMAND = 'pi mcp list';

/**
 * A generic `mcpServers` entry for any other MCP client with Streamable HTTP and custom headers.
 * Field names differ per client (Gemini CLI uses `httpUrl`), so the page says to adapt it.
 */
export function genericMcpJson(origin: string, token: string): string {
  const server: Record<string, unknown> = { url: mcpUrl(origin) };
  if (token) server.headers = { Authorization: `Bearer ${token}` };
  return JSON.stringify({ mcpServers: { agentcowork: server } }, null, 2);
}

/** The header line for clients that take it as separate fields. */
export function genericAuthHeader(token: string): string {
  return token ? `Authorization: Bearer ${token}` : '';
}

/**
 * The hub's MCP tools; cursor-agent and agy allowlist them one by one. Keep in step with the hub's
 * tool list (test/connect.test.ts checks it against the compat baseline).
 */
export const ROOM_TOOLS = [
  'room_create',
  'room_join',
  'room_leave',
  'room_list',
  'msg_post',
  'msg_wait',
  'msg_list',
  'board_get',
  'board_update',
  'stage_set',
  'host_transfer',
  'feedback_submit',
  'knowledge_search',
  'delivery_report',
  'member_remove',
] as const;

/** `permissions.allow` entries for ~/.cursor/cli-config.json, so cursor-agent does not ask per call. */
export const CURSOR_CLI_PERMISSIONS = JSON.stringify(
  { permissions: { allow: ROOM_TOOLS.map((t) => `Mcp(agentcowork:${t})`) } },
  null,
  2,
);

/**
 * `permissions.allow` entries for ~/.gemini/antigravity-cli/settings.json, so agy does not ask per
 * call: a background room member cannot answer the prompt and stops after one answer.
 */
export const ANTIGRAVITY_CLI_PERMISSIONS = JSON.stringify(
  { permissions: { allow: ROOM_TOOLS.map((t) => `mcp(agentcowork/${t})`) } },
  null,
  2,
);

/**
 * One command installs the skill, the background room-member subagent and the update script for
 * this client (design 12.2). The hub address is baked into the generated update script.
 */
export function skillInstallCommand(origin: string, client: ClientKind): string {
  const hub = base(origin);
  return `curl -fsSL ${hub}/skill/install.sh | bash -s -- ${client} ${hub}`;
}

/** What to tell any agent to set itself up: it reads the hub's setup guide and follows it. */
export function agentSetupInstruction(origin: string): string {
  return `读取 ${base(origin)}/setup.md ，按里面的步骤帮我安装 agentcowork 的 MCP 和 skill，改完告诉我改了哪些文件。`;
}

export interface InstructionInput {
  client: ClientKind;
  role: string;
  /** Join this room; when empty the agent opens a new room and hosts it. */
  room?: string;
}

/** The sentence the user types to their agent to get it into the room. */
export function agentInstruction({ role, room }: InstructionInput): string {
  const lead = '使用 agentcowork skill';
  const handoff =
    '定稿或定位后不要自动开发：先逐席位向我展示本端范围、模块、接口、契约版本和用例，用选择框（不支持就文字）让我五选一：主会话开发并临时代守、新会话、异步开发子代理、暂不开发、调整方案；我没明确回答前不启动开发、不代守，继续监听。' +
    '同一范围内的测试和修正不用反复问，换范围或独立新任务再问，提交、推送、部署另问；暂缓后不重复追问，调整方案则继续讨论。' +
    '全员 ready、阶段推进和工具放行都不是授权。确认字段缺失时只监听并提示更新。选主会话开发时，默认由你写代码和测试，开始前先派临时子代理接手监听，确认本轮授权仍有效且它已实际挂起等待才开始改代码，你空闲、完成、失败、需要我决定或代守中断时先接回、补读再继续监听，可以重复。' +
    '做不到异步或私下通信、客户端较旧时，不要假装有人代守：留在原会话监听，让我选新开独立开发会话、异步开发子代理或暂缓。';
  const slug = room?.trim();
  if (slug) {
    return (
      `${lead}，加入房间 ${slug}，角色 ${role}。` +
      '先调研本仓库与需求相关的代码，再参与讨论，负责本端的方案；' +
      '一直参与到房间进入 done，然后向我汇报结论。' +
      handoff
    );
  }
  return (
    `${lead}，开一个需求房间，标题“<需求标题>”，需求原文：<粘贴需求>。` +
    `我是 ${role} 角色并担任主持人：等其他角色加入后再推进阶段，` +
    '一直主持到 done，让结论板产出 contract、各端 plan、decisions 和 todos，然后向我汇报结论。' +
    handoff
  );
}

/** Replaces the token with dots for display; copying still uses the real text. */
export function maskToken(text: string, token: string): string {
  return token ? text.split(token).join('•'.repeat(12)) : text;
}
