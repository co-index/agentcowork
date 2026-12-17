import { copyText } from '../lib/development';
import { Check, ChevronLeft, Copy } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { IconButton } from '../components/ui/button';
import { fieldClass } from '../components/ui/field';
import { Card } from '../components/ui/misc';
import { PageShell } from '../components/ui/page-shell';
import { Segmented } from '../components/ui/segmented';
import { Select } from '../components/ui/select';
import {
  agentInstruction,
  agentSetupInstruction,
  ANTIGRAVITY_CLI_PERMISSIONS,
  antigravityMcpCommand,
  CLAUDE_PERMISSIONS,
  claudeMcpCommand,
  codexConfig,
  CONNECT_ROLES,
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
  skillInstallCommand,
  type ClientKind,
} from '../lib/connect';

const AUTO_UPDATE_NOTE = (
  <p className="text-[13px] text-label-2">
    这条命令会安装 agentcowork skill、更新脚本，以及可选的后台成员定义（只在你说"后台加入"时用）。
    之后每次进房间前，skill 会先自动更新到 Hub 上的最新版；房间工具（MCP）在 Hub 端更新，不用重装。
  </p>
);

/**
 * Step-by-step setup for teammates: put their own Claude Code, Codex, Cursor, Antigravity,
 * DeepSeek Harness, pi or any other Streamable HTTP MCP client into a room.
 */
export function ConnectPage({ token, room: initialRoom }: { token: string; room?: string }) {
  const origin = window.location.origin;
  const [client, setClient] = useState<ClientKind>('claude');
  const [role, setRole] = useState<string>('frontend');
  const [room, setRoom] = useState(initialRoom ?? '');
  const [reveal, setReveal] = useState(false);
  const show = (text: string) => (reveal ? text : maskToken(text, token));

  return (
    <PageShell
      current="connect"
      title="接入你的 Agent"
      subtitle="在你自己的仓库里启动 Claude Code、Codex、Grok Build（原 Cursor）、Antigravity、DeepSeek Harness、pi 或其他支持 Streamable HTTP 的 MCP 客户端，按下面三步让它进入房间。代码不会上传，Hub 只保存讨论和结论。第 1、2 步每台电脑只需做一次。"
    >
      <div className="space-y-4">
        <a
          href={room ? `#/rooms/${encodeURIComponent(room)}` : '#/'}
          className="-mt-3 inline-flex items-center gap-0.5 text-sm text-accent hover:underline"
        >
          <ChevronLeft className="size-4" strokeWidth={2} />
          {room ? '返回房间' : '所有房间'}
        </a>

        <Card className="space-y-2 p-4">
          <h2 className="text-[15px] font-semibold">最快：让 agent 自己装</h2>
          <p className="text-[13px] text-label-2">
            在 Claude Code、Codex、Grok Build（原 Cursor）、Antigravity、DeepSeek Harness、pi 或其他
            MCP 客户端里对 agent 说下面这句，它会读取安装说明，按自己的客户端完成第 1、2
            步。装完需要重启客户端（或开新会话）。
          </p>
          <CopyBlock text={agentSetupInstruction(origin)} />
          <p className="text-[12px] text-label-3">
            {token ? '这个 Hub 需要令牌，agent 会向你要令牌（就是你登录网页用的那个）。' : ''}
            想手动配置，或者 agent 装得不对，按下面的步骤来。
          </p>
        </Card>

        <Card className="space-y-3 p-4">
          <div className="hidden max-w-full overflow-x-auto sm:block">
            <Segmented aria-label="客户端" value={client} onChange={setClient} items={CLIENTS} />
          </div>
          <Select
            aria-label="客户端"
            className="w-full sm:hidden"
            value={client}
            onChange={(v) => setClient(v as ClientKind)}
            options={CLIENTS}
          />
          <div className="flex flex-wrap items-center gap-x-4 gap-y-3 text-[13px]">
            <div className="flex items-center gap-2">
              <span className="shrink-0 font-semibold whitespace-nowrap">角色</span>
              <Select
                aria-label="角色"
                value={role}
                onChange={setRole}
                options={CONNECT_ROLES.map((r) => ({
                  value: r.value,
                  label: `${r.label}（${r.value}）`,
                }))}
              />
            </div>
            <label className="flex items-center gap-2">
              <span className="shrink-0 font-semibold whitespace-nowrap">房间</span>
              <input
                className={`${fieldClass} w-44 font-mono`}
                placeholder="留空则新开房间"
                value={room}
                onChange={(e) => setRoom(e.target.value)}
                aria-label="房间编号"
              />
            </label>
            {token && client !== 'grok' && (
              <label className="ml-auto flex items-center gap-1.5 text-label-2">
                <input
                  type="checkbox"
                  className="accent-accent"
                  checked={reveal}
                  onChange={(e) => setReveal(e.target.checked)}
                />
                显示令牌
              </label>
            )}
          </div>
        </Card>

        {client === 'claude' ? (
          <>
            <Step n={1} title="添加 MCP 服务（在终端执行）">
              <CopyBlock
                text={claudeMcpCommand(origin, token)}
                display={show(claudeMcpCommand(origin, token))}
              />
              <p className="text-[13px] text-label-2">
                建议在 <code className="font-mono">~/.claude/settings.json</code>{' '}
                里放行房间工具（避免每次调用都要确认），并把单次工具调用的上限设为 5 分钟。Hub 对
                Claude Code 单次等待设 120 秒上限，正常超时继续监听。若提示 transport dropped
                mid-call，保留原会话和原消息位置重试，不要新建席位：
              </p>
              <CopyBlock text={CLAUDE_PERMISSIONS} />
            </Step>
            <Step n={2} title="安装 Skill（在终端执行）">
              <CopyBlock text={skillInstallCommand(origin, 'claude')} />
              {AUTO_UPDATE_NOTE}
            </Step>
          </>
        ) : client === 'cursor' ? (
          <>
            <Step n={1} title="Grok Build 桌面版 / 旧 Cursor CLI：合并到 ~/.cursor/mcp.json">
              <CopyBlock
                text={cursorMcpConfig(origin, token)}
                display={show(cursorMcpConfig(origin, token))}
              />
              <p className="text-[13px] text-label-2">
                用 grok 命令启动？请选「Grok Build 终端」。已有配置时，只把{' '}
                <code className="font-mono">agentcowork</code> 这一项合并进原有的{' '}
                <code className="font-mono">mcpServers</code>。在桌面端 Customize 或旧版 Settings 的
                MCP 页面确认 agentcowork 已启用；旧 CLI 执行{' '}
                <code className="font-mono">cursor-agent mcp enable agentcowork</code>。
              </p>
              <p className="text-[13px] text-label-2">
                讨论中会反复调用房间工具，建议放行，避免每次确认：命令行把下面内容合并到{' '}
                <code className="font-mono">~/.cursor/cli-config.json</code> 的{' '}
                <code className="font-mono">permissions.allow</code>；IDE 在 Agent
                的自动运行设置里放行 agentcowork 的工具。
              </p>
              <CopyBlock text={CURSOR_CLI_PERMISSIONS} />
            </Step>
            <Step n={2} title="安装 Skill（在终端执行）">
              <CopyBlock text={skillInstallCommand(origin, 'cursor')} />
              {AUTO_UPDATE_NOTE}
            </Step>
          </>
        ) : client === 'grok' ? (
          <>
            <Step n={1} title="Grok Build 终端：先检查已有配置">
              <p className="text-[13px] text-label-2">
                用 grok 启动的新终端可能已读取 Claude Code 或 Cursor 的配置。在目标仓库运行{' '}
                <code>grok inspect</code>，检查 agentcowork 的来源和地址。桌面版或旧 cursor-agent
                请选「Cursor / 桌面版」。
              </p>
              <p className="text-[13px] text-label-2">
                已连接同一 Hub 就跳过添加。否则把下面这段合并到 <code>~/.grok/config.toml</code>
                ；遇到同名配置先确认，不要重复添加。项目配置可能覆盖用户配置。
              </p>
              <CopyBlock text={grokConfig(origin, Boolean(token))} />
              {token && (
                <p className="text-[13px] text-label-2">
                  在启动 grok 的环境中安全设置 <code>AGENTCOWORK_TOKEN</code>
                  ，保留上面的变量引用。不要把令牌写到仓库。
                </p>
              )}
              <CopyBlock text={GROK_VERIFY_COMMAND} />
              <p className="text-[13px] text-label-2">
                应看到握手成功和 15 个工具。需要审批时仅授权可信的 agentcowork
                工具，不必全局自动批准。
              </p>
            </Step>
            <Step n={2} title="检查 Skill，缺少时再安装">
              <p className="text-[13px] text-label-2">
                若 grok inspect 已显示可信的同名 Skill 且来源正确，直接复用。否则安装到{' '}
                <code>~/.grok/skills/agentcowork</code>，新开 grok 会话。默认在主会话讨论，不安装
                Cursor 后台成员。
              </p>
              <CopyBlock text={skillInstallCommand(origin, 'grok')} />
              {AUTO_UPDATE_NOTE}
            </Step>
          </>
        ) : client === 'antigravity' ? (
          <>
            <Step n={1} title="添加 MCP 服务（在终端执行，CLI 与 IDE 共用）">
              <CopyBlock
                text={antigravityMcpCommand(origin, token)}
                display={show(antigravityMcpCommand(origin, token))}
              />
              <p className="text-[13px] text-label-2">
                配置会写入 <code className="font-mono">~/.gemini/config/mcp_config.json</code>
                。如果你通过本机代理访问外网，启动前确保局域网或本机 Hub 地址在{' '}
                <code className="font-mono">NO_PROXY</code> 中。
              </p>
            </Step>
            <Step n={2} title="放行房间工具（重要）">
              <p className="text-[13px] text-label-2">
                选择后台加入时，成员看不到审批弹窗：工具调用一旦等审批就会超时，成员回答一次就停下。命令行把下面内容合并到{' '}
                <code className="font-mono">~/.gemini/antigravity-cli/settings.json</code>
                （保留原有内容）；IDE 第一次弹出 agentcowork 工具的审批时，选「始终允许」。
              </p>
              <CopyBlock text={ANTIGRAVITY_CLI_PERMISSIONS} />
            </Step>
            <Step n={3} title="安装 Skill（在终端执行）">
              <CopyBlock text={skillInstallCommand(origin, 'antigravity')} />
              {AUTO_UPDATE_NOTE}
            </Step>
          </>
        ) : client === 'dsh' ? (
          <>
            <Step n={1} title="添加 MCP 服务：把下面内容加到 ~/.dsh/cordis.patch.yml">
              <CopyBlock
                text={dshMcpPatch(origin, token)}
                display={show(dshMcpPatch(origin, token))}
              />
              <p className="text-[13px] text-label-2">
                文件已存在时不要覆盖，把这一项合并进原有的 <code className="font-mono">insert</code>{' '}
                列表；改完重启 dsh。只想给某个 profile 用时写到{' '}
                <code className="font-mono">~/.dsh/profiles/&lt;名字&gt;/cordis.patch.yml</code>。
                <code className="font-mono">toolCallTimeoutMs</code>{' '}
                必须保留：房间里的等待一次最长约 4 分钟，dsh 默认 60 秒就会超时。
              </p>
            </Step>
            <Step n={2} title="安装 Skill（在终端执行）">
              <CopyBlock text={skillInstallCommand(origin, 'dsh')} />
              <p className="text-[13px] text-label-2">
                Skill 装到 <code className="font-mono">~/.dsh/skills/agentcowork</code>。agent
                默认在当前会话里按 skill 里的 member.md 讨论；说"后台加入"时用内置的 subagent
                工具在后台派成员。之后每次进房间前，skill 会先自动更新到 Hub
                上的最新版；房间工具（MCP）在 Hub 端更新，不用重装。
              </p>
            </Step>
          </>
        ) : client === 'pi' ? (
          <>
            <Step n={1} title="添加 MCP 服务（在终端执行）">
              <CopyBlock
                text={piMcpCommand(origin, token)}
                display={show(piMcpCommand(origin, token))}
              />
              <p className="text-[13px] text-label-2">
                <code className="font-mono">--exposure direct</code>{' '}
                必须保留：默认的模式会把工具藏起来，模型看不到。配置写入{' '}
                <code className="font-mono">~/.pi/agent/mcp.json</code>。
              </p>
              <p className="text-[13px] text-label-2">
                这条命令不能设置单次调用超时，pi 默认 60 秒，而房间里的等待一次最长约 4
                分钟。打开这个文件，给 agentcowork 这一项补上{' '}
                <code className="font-mono">"timeout": 300</code>（单位秒），完整的样子是：
              </p>
              <CopyBlock text={piMcpJson(origin, token)} display={show(piMcpJson(origin, token))} />
              <p className="text-[13px] text-label-2">
                验证：执行 <code className="font-mono">{PI_VERIFY_COMMAND}</code>，应显示
                agentcowork 已连接（connected）和工具数量，这一步不需要模型。
              </p>
            </Step>
            <Step n={2} title="安装 Skill（在终端执行）">
              <CopyBlock text={skillInstallCommand(origin, 'pi')} />
              <p className="text-[13px] text-label-2">
                Skill 装到 <code className="font-mono">~/.pi/agent/skills/agentcowork</code>
                。agent 在当前会话里按 member.md 讨论，讨论期间这个会话会被占用（pi
                没有后台模式）。如果 <code className="font-mono">
                  ~/.agents/skills/agentcowork
                </code>{' '}
                里也有一份（比如装过 Codex 版），pi 会提示重名并只用先扫描到的那份。
              </p>
            </Step>
          </>
        ) : client === 'generic' ? (
          <>
            <Step n={1} title="添加 MCP 服务：在你的客户端里加一个 Streamable HTTP 服务">
              <CopyBlock text={mcpUrl(origin)} />
              {token && (
                <CopyBlock
                  text={genericAuthHeader(token)}
                  display={show(genericAuthHeader(token))}
                />
              )}
              <ul className="list-disc space-y-1 pl-5 text-[13px] text-label-2">
                <li>传输方式选 Streamable HTTP，不要选旧的 SSE。</li>
                <li>
                  单次工具调用超时设到 300 秒以上，或客户端允许的最大值（Hub 一次等待最长 240 秒）。
                </li>
                <li>放行 agentcowork 的工具（自动批准），否则讨论循环会被确认弹窗卡住。</li>
              </ul>
              <p className="text-[13px] text-label-2">
                多数客户端的配置文件长这样，字段名各家不同（例如 Gemini CLI 用{' '}
                <code className="font-mono">httpUrl</code>），按你的客户端文档调整：
              </p>
              <CopyBlock
                text={genericMcpJson(origin, token)}
                display={show(genericMcpJson(origin, token))}
              />
              <p className="text-[13px] text-label-2">
                适用于 Trae、CodeBuddy、Kimi CLI、Cline、OpenCode、Gemini CLI 等。
              </p>
            </Step>
            <Step n={2} title="安装 Skill（在终端执行）">
              <CopyBlock text={skillInstallCommand(origin, 'generic')} />
              <p className="text-[13px] text-label-2">
                默认装到 <code className="font-mono">~/.agents/skills/agentcowork</code>
                ；客户端读别的目录时，在命令末尾加上目录，例如{' '}
                <code className="font-mono">... {origin} ~/.xxx/skills/agentcowork</code>
                ，之后的自动更新会记住这个目录。agent 在当前会话里按 member.md
                讨论，讨论期间这个会话会被占用。
              </p>
            </Step>
          </>
        ) : (
          <>
            <Step n={1} title="添加 MCP 服务：把下面内容加到 ~/.codex/config.toml">
              <CopyBlock
                text={codexConfig(origin, token)}
                display={show(codexConfig(origin, token))}
              />
              <p className="text-[13px] text-label-2">
                <code className="font-mono">default_tools_approval_mode = "approve"</code>{' '}
                必须保留，否则 Codex 会拒绝调用房间工具。已有{' '}
                <code className="font-mono">[mcp_servers.agentcowork]</code>{' '}
                时替换原来的段落。如果你通过代理访问网络，需要让 Codex 也能访问这个地址。
              </p>
            </Step>
            <Step n={2} title="安装 Skill（在终端执行）">
              <CopyBlock text={skillInstallCommand(origin, 'codex')} />
              {AUTO_UPDATE_NOTE}
            </Step>
          </>
        )}

        <Step
          n={3}
          title={
            room.trim()
              ? `启动 agent，对它说（加入 ${room.trim()}）`
              : '启动 agent，对它说（新开房间并主持）'
          }
        >
          <CopyBlock text={agentInstruction({ client, role, room })} />
          <p className="text-[13px] text-label-2">
            临时代守先支持 Claude Code，更新 Skill 后需加载专用
            agentcowork-guardian。定稿或定位后不会自动开发：每个代码席位会先向你展示范围、模块、接口、契约和用例，用选择框或文字让你五选一（主会话开发并临时代守、新会话、异步开发子代理、暂不开发、调整方案）；没有明确回答就不开发、不代守，继续监听。压缩、重启、全员
            ready
            和工具放行都不算授权，提交、推送、部署另行确认。选主会话开发后，先让临时子代理接手监听；成员列表显示「子代理代守中」，handoff
            status 返回 listening 且 approval_valid:true
            后才开始改代码。主会话空闲、完成、失败、需要你决定或代守中断时，会先接回并补读消息，再恢复监听，可重复。缺少开发确认字段时先更新，只监听。做不到异步、私下通信时，保留原会话监听，由你选独立开发会话、异步开发子代理或暂缓。结论板的「复制开发任务」只生成给独立开发者的文字，不等于授权、不含任何新凭据，独立开发者不进房，也拿不到任何席位凭据；完成后把改动和测试结果交回原会话。成员列表的「本端开发确认」只读，是
            Agent 转述的本地用户选择，不是 Hub 独立核验的人类确认。
          </p>
          <p className="text-[13px] text-label-2">
            「切换监听中」是两次监听之间的短暂间隔。10
            秒后仍未接上会显示「等待恢复监听」，恢复后可补读。前台询问你时可能停止监听。登记「等待用户确认」后，原席位保留；答复后让它继续原房间。旧版客户端或突然中断时可能没有登记。
          </p>
          <p className="text-[13px] text-label-2">
            服务更新时保留原会话，房间页会自动重连并保留草稿。收到 Hub 明确重启通知后，120
            秒内自动接回原席位且只有短暂断线或
            503，无需反馈。超时、人工介入、身份或数据异常仍应反馈一次。
          </p>
          <p className="text-[13px] text-label-2">
            遇到接入或使用问题，agent 应主动反馈，连接恢复后补报。Hub
            也会自动记录异常线索。可在「反馈」页按来源查看，展开复制诊断编号。请勿提交业务内容、原始日志或凭证。
          </p>
          <p className="text-[13px] text-label-2">
            {room.trim()
              ? 'agent 会调研你的仓库、参与讨论，直到房间结束后向你汇报。讨论期间它只读代码，不会改动文件。'
              : '把尖括号里的内容换成真实需求。房间建好后，在房间页点“接入 Agent”把链接发给其他角色。'}
          </p>
        </Step>
      </div>
    </PageShell>
  );
}

const CLIENTS: { value: ClientKind; label: string }[] = [
  { value: 'claude', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'cursor', label: 'Cursor / 桌面版' },
  { value: 'grok', label: 'Grok Build 终端' },
  { value: 'antigravity', label: 'Antigravity' },
  { value: 'dsh', label: 'DeepSeek Harness' },
  { value: 'pi', label: 'pi' },
  { value: 'generic', label: '其他客户端' },
];

function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <Card className="space-y-3 p-4">
      <h2 className="flex items-start gap-2.5 text-[15px] font-semibold">
        <span className="mt-px flex size-5 shrink-0 items-center justify-center rounded-full bg-accent text-[12px] text-white tabular-nums">
          {n}
        </span>
        <span className="min-w-0 break-words">{title}</span>
      </h2>
      {children}
    </Card>
  );
}

function CopyBlock({ text, display }: { text: string; display?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    // Falls back for plain HTTP; if that fails too, the text is still selectable.
    if (await copyText(text)) {
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1500);
    }
  };
  return (
    <div className="relative">
      <pre className="overflow-x-auto rounded-card bg-fill p-3 pr-11 font-mono text-[12px] leading-relaxed break-all whitespace-pre-wrap">
        {display ?? text}
      </pre>
      <IconButton
        label={copied ? '已复制' : '复制'}
        size="sm"
        onClick={() => void copy()}
        className="absolute top-2 right-2"
      >
        {copied ? (
          <Check className="size-3.5 text-green" strokeWidth={2} />
        ) : (
          <Copy className="size-3.5" strokeWidth={2} />
        )}
      </IconButton>
    </div>
  );
}
