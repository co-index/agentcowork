import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  agentInstruction,
  agentSetupInstruction,
  ANTIGRAVITY_CLI_PERMISSIONS,
  antigravityMcpCommand,
  claudeMcpCommand,
  codexConfig,
  CURSOR_CLI_PERMISSIONS,
  cursorMcpConfig,
  dshMcpPatch,
  genericAuthHeader,
  genericMcpJson,
  grokConfig,
  GROK_VERIFY_COMMAND,
  maskToken,
  mcpUrl,
  PI_VERIFY_COMMAND,
  piMcpCommand,
  piMcpJson,
  CLAUDE_PERMISSIONS,
  skillInstallCommand,
  ROOM_TOOLS,
} from '../src/lib/connect';

const origin = 'https://cowork.example.com/';
const token = 'acw_secret_123';

describe('connect page text', () => {
  it('builds the MCP url without a double slash', () => {
    expect(mcpUrl(origin)).toBe('https://cowork.example.com/mcp');
  });

  it('Claude command registers the hub for the user with a bearer header', () => {
    const cmd = claudeMcpCommand(origin, token);
    expect(cmd).toContain('claude mcp add --transport http --scope user agentcowork');
    expect(cmd).toContain('https://cowork.example.com/mcp');
    expect(cmd).toContain(`"Authorization: Bearer ${token}"`);
  });

  it('Codex config approves tools and carries the token', () => {
    const toml = codexConfig(origin, token);
    expect(toml).toContain('[mcp_servers.agentcowork]');
    expect(toml).toContain('url = "https://cowork.example.com/mcp"');
    expect(toml).toContain(`Authorization = "Bearer ${token}"`);
    expect(toml).toContain('default_tools_approval_mode = "approve"');
  });

  it('configures Grok TUI with native HTTP TOML and an optional environment reference', () => {
    const open = grokConfig(origin, false);
    expect(open).toBe(
      '[mcp_servers.agentcowork]\nurl = "https://cowork.example.com/mcp"\ntool_timeout_sec = 300',
    );
    const gated = grokConfig(origin, true);
    expect(gated).toContain('headers = { Authorization = "Bearer ${AGENTCOWORK_TOKEN}" }');
    expect(gated).not.toContain('http_headers');
    expect(GROK_VERIFY_COMMAND).toContain('grok mcp doctor agentcowork');
    expect(GROK_VERIFY_COMMAND).toContain('grok mcp list-tools agentcowork');
    expect(agentInstruction({ client: 'grok', role: 'backend', room: 'REQ-1' })).toContain(
      '加入房间 REQ-1',
    );
  });

  it('Antigravity command registers the hub', () => {
    const mcp = antigravityMcpCommand(origin, token);
    expect(mcp).toBe(
      `agy mcp add --header "Authorization: Bearer ${token}" agentcowork https://cowork.example.com/mcp`,
    );
  });

  it('instruction joins a given room, or opens and hosts a new one', () => {
    const join = agentInstruction({ client: 'codex', role: 'frontend', room: ' REQ-1 ' });
    expect(join).toContain('加入房间 REQ-1，角色 frontend');
    expect(join).toContain('使用 agentcowork skill');
    const agyJoin = agentInstruction({ client: 'antigravity', role: 'backend', room: 'REQ-2' });
    expect(agyJoin).toContain('agentcowork skill');
    expect(agyJoin).toContain('加入房间 REQ-2，角色 backend');
    const host = agentInstruction({ client: 'claude', role: 'product' });
    expect(host).toContain('agentcowork skill');
    expect(host).toContain('开一个需求房间');
    expect(host).toContain('主持人');
  });

  it('instruction asks for a per-seat local choice before any development', () => {
    for (const room of ['REQ-1', '']) {
      const text = agentInstruction({ client: 'claude', role: 'backend', room });
      for (const term of [
        '不要自动开发',
        '逐席位',
        '范围、模块、接口、契约版本和用例',
        '选择框',
        '主会话开发并临时代守、新会话、异步开发子代理、暂不开发、调整方案',
        '没明确回答前不启动开发、不代守',
        '换范围或独立新任务再问',
        '提交、推送、部署另问',
        '暂缓后不重复追问',
        '调整方案则继续讨论',
      ])
        expect(text).toContain(term);
    }
  });

  it('instruction makes the main session develop and only lends listening to a verified guardian', () => {
    for (const room of ['REQ-1', '']) {
      const text = agentInstruction({ client: 'claude', role: 'backend', room });
      for (const term of [
        '主会话',
        '临时子代理',
        '实际挂起等待',
        '接回',
        '补读',
        '可以重复',
        '不要假装有人代守',
        '独立开发会话',
        '异步开发子代理',
        '暂缓',
      ])
        expect(text).toContain(term);
      expect(text).not.toMatch(/ticket|guard_token|reclaim_token|原会话继续监听/);
    }
  });

  it('one command installs the skill and subagent for each client', () => {
    for (const client of [
      'claude',
      'cursor',
      'grok',
      'antigravity',
      'codex',
      'dsh',
      'pi',
      'generic',
    ] as const) {
      const cmd = skillInstallCommand(origin, client);
      expect(cmd).toBe(
        `curl -fsSL https://cowork.example.com/skill/install.sh | bash -s -- ${client} https://cowork.example.com`,
      );
      expect(cmd).not.toContain(token);
    }
  });

  it('DeepSeek Harness patch adds a streamable-http server row with a long tool timeout', () => {
    const patch = dshMcpPatch(origin, token);
    expect(patch).toContain("name: '@deepseek-ai/dsh-mcp-manager/server'");
    expect(patch).toContain('serverName: agentcowork');
    expect(patch).toContain('transport: streamable-http');
    expect(patch).toContain('url: https://cowork.example.com/mcp');
    expect(patch).toContain(`Authorization: 'Bearer ${token}'`);
    // Longer than msg_wait's longest wait, or dsh cuts every long wait off at 60 s.
    expect(Number(/toolCallTimeoutMs: (\d+)/.exec(patch)?.[1])).toBeGreaterThanOrEqual(240_000);
    expect(dshMcpPatch(origin, '')).not.toContain('headers');
  });

  it('pi command registers the hub with direct exposure and masks like the others', () => {
    const cmd = piMcpCommand(origin, token);
    expect(cmd).toContain('pi mcp add agentcowork --url https://cowork.example.com/mcp');
    expect(cmd).toContain(`--header "Authorization=Bearer ${token}"`);
    expect(cmd).toContain('--exposure direct');
    expect(maskToken(cmd, token)).not.toContain(token);
    const open = piMcpCommand(origin, '');
    expect(open).not.toContain('--header');
    expect(open).toContain('--exposure direct');
    expect(PI_VERIFY_COMMAND).toBe('pi mcp list');
  });

  it('pi mcp.json entry is direct and waits up to 300 seconds', () => {
    const entry = JSON.parse(piMcpJson(origin, token)).mcpServers.agentcowork;
    expect(entry).toMatchObject({
      url: 'https://cowork.example.com/mcp',
      headers: { Authorization: `Bearer ${token}` },
      exposure: 'direct',
      timeout: 300,
    });
    expect(typeof entry.description).toBe('string');
    expect(JSON.parse(piMcpJson(origin, '')).mcpServers.agentcowork.headers).toBeUndefined();
    expect(maskToken(piMcpJson(origin, token), token)).not.toContain(token);
  });

  it('generic snippet is a plain mcpServers entry with the bearer header', () => {
    expect(JSON.parse(genericMcpJson(origin, token))).toEqual({
      mcpServers: {
        agentcowork: {
          url: 'https://cowork.example.com/mcp',
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    });
    expect(JSON.parse(genericMcpJson(origin, '')).mcpServers.agentcowork).toEqual({
      url: 'https://cowork.example.com/mcp',
    });
    expect(genericAuthHeader(token)).toBe(`Authorization: Bearer ${token}`);
    expect(genericAuthHeader('')).toBe('');
    expect(maskToken(genericAuthHeader(token), token)).not.toContain(token);
  });

  it('Claude permissions also allow the update script', () => {
    const allow: string[] = JSON.parse(CLAUDE_PERMISSIONS).permissions.allow;
    expect(allow).toContain('Bash(bash ~/.claude/skills/agentcowork/scripts/update.sh:*)');
    expect(allow).toContain('Bash(~/.claude/skills/agentcowork/scripts/update.sh:*)');
  });

  it('Cursor config is an mcpServers entry, with a header only when a token is needed', () => {
    const withToken = JSON.parse(cursorMcpConfig(origin, token));
    expect(withToken.mcpServers.agentcowork).toEqual({
      url: 'https://cowork.example.com/mcp',
      headers: { Authorization: `Bearer ${token}` },
    });
    const open = JSON.parse(cursorMcpConfig(origin, ''));
    expect(open.mcpServers.agentcowork).toEqual({ url: 'https://cowork.example.com/mcp' });
  });

  it('cursor-agent permissions allow every hub tool', () => {
    const allow: string[] = JSON.parse(CURSOR_CLI_PERMISSIONS).permissions.allow;
    expect(allow).toHaveLength(ROOM_TOOLS.length);
    expect(allow).toContain('Mcp(agentcowork:msg_wait)');
    expect(allow).toContain('Mcp(agentcowork:delivery_report)');
    expect(ROOM_TOOLS).toHaveLength(new Set(ROOM_TOOLS).size);
  });

  it('lists exactly the tools in the hub compat baseline', () => {
    const baseline = JSON.parse(
      readFileSync(
        fileURLToPath(
          new URL('../../server/test/fixtures/mcp-compat-baseline.json', import.meta.url),
        ),
        'utf8',
      ),
    ) as { tools: Record<string, unknown> };
    expect([...ROOM_TOOLS].sort()).toEqual(Object.keys(baseline.tools).sort());
  });

  it('agy permissions allow every hub tool as mcp(server/tool)', () => {
    const allow: string[] = JSON.parse(ANTIGRAVITY_CLI_PERMISSIONS).permissions.allow;
    expect(allow).toHaveLength(ROOM_TOOLS.length);
    expect(allow).toContain('mcp(agentcowork/msg_wait)');
    expect(allow.every((r) => /^mcp\(agentcowork\/[a-z_]+\)$/.test(r))).toBe(true);
  });

  it('Cursor agents are told to use the skill', () => {
    expect(agentInstruction({ client: 'cursor', role: 'frontend', room: 'REQ-3' })).toContain(
      '使用 agentcowork skill，加入房间 REQ-3',
    );
  });

  it('leaves out the auth header when the hub needs no token', () => {
    expect(claudeMcpCommand(origin, '')).toBe(
      'claude mcp add --transport http --scope user agentcowork https://cowork.example.com/mcp',
    );
    expect(antigravityMcpCommand(origin, '')).toBe(
      'agy mcp add agentcowork https://cowork.example.com/mcp',
    );
    const toml = codexConfig(origin, '');
    expect(toml).not.toContain('Authorization');
    expect(toml).toContain('default_tools_approval_mode = "approve"');
  });

  it('setup instruction points the agent at the hub setup guide, without the token', () => {
    const text = agentSetupInstruction(origin);
    expect(text).toContain('https://cowork.example.com/setup.md');
    expect(text).not.toContain(token);
  });

  it('masks the token for display only', () => {
    expect(maskToken(codexConfig(origin, token), token)).not.toContain(token);
    expect(maskToken('no token here', '')).toBe('no token here');
  });
});
