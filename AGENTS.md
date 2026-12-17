# AGENTS.md

给在本仓库工作的 coding agent 的说明。

## 项目

AgentCowork：AI agent 协同工作空间（Agent + Cowork），每个角色带着自己的 agent 协同工作。各开发者的 agent 通过 MCP（Streamable HTTP）接入同一个房间，讨论需求方案、对齐接口契约、联合排查 bug。开源，可私有化部署。

## 当前状态

- M0、M1、M2 的代码已完成：`packages/server`（Hub）、`packages/web`（Web）、`skill/`（agent 行为规范）；M4 的大部分已提前完成，已有试点团队用真实需求开房间
- 验收：M1 已完成（Cursor、Gemini CLI 的超时上限转为 M4 待办）；M2 还差一个真实房间完成联调走到 `done`，见 `docs/03-roadmap.md` 和 `docs/05-client-compat.md` 3.9
- 下一步：推动一个真实房间走完联调；M3（Server 模式）
- 常用命令：`pnpm test`、`pnpm typecheck`（TS 7，代替 ESLint）、`pnpm lint`（Prettier）、`pnpm host`

## 必读文档（开始任何工作前）

1. `docs/02-design.md`：架构、数据模型、MCP 工具、讨论协议、安全。**实现以它为准**
2. `docs/03-roadmap.md`：里程碑、任务清单、验收标准
3. `docs/01-research.md`：调研背景，以及从 AgentChatBus 借鉴的设计
4. `docs/04-agent-skill.md`：接入房间的 agent 行为规范

## 约定

- TypeScript 7 strict，Node 22 LTS，pnpm workspace；不用 ESLint，静态检查靠 `tsc`
- 分层：`transports/`（MCP / REST）只做协议转换，业务逻辑放在 `services/`，存储、事件、认证都通过接口访问（见设计文档第 4、14 节）
- 单个文件尽量不超过 500 行
- 文档使用中文；代码、注释、commit message 使用英文
- 新功能必须附带 Vitest 测试；MCP 行为用 SDK Client 做端到端测试
- 只使用 MCP Streamable HTTP，不实现已弃用的 HTTP+SSE 传输
- 实现与设计文档不一致时，先更新设计文档再改代码，并在 commit 中说明原因
- 完成路线图中的任务后，勾选 `docs/03-roadmap.md` 中对应的复选框

## 向后兼容（部署时房间可能正在讨论）

Hub 部署时总可能有房间在讨论，agent 用的还是旧版 Skill、手里拿着旧的 `participant_id` 和会话。每个改动都要让新版本接得住这些，详见设计文档 9.3。

- **MCP 工具只增不减**：不删工具、不改工具名、不删参数、不把可选参数改成必填、不改已有字段的类型和含义；新能力用新工具或新的可选字段。`test/compat.test.ts` 对照基线检查，有意的不兼容改动要同时改 `test/fixtures/mcp-compat-baseline.json` 并在 commit 里说明
- **返回结果只加字段**：已有字段继续返回，agent 可能依赖它们；错误码只增不改
- **返回结果的键路径有基线**：`test/compat.test.ts` 用一段固定脚本调用每个工具，把返回结果的键路径记进同一个基线文件；基线里有而现在没有的路径让测试失败。新增字段后用 `UPDATE_COMPAT_BASELINE=1` 把新路径记进去
- **MCP SDK 固定确切版本**（不加 `^`）：`transports/mcp/endpoint.ts` 的会话恢复用了 SDK 传输的私有字段（`_webStandardTransport`、`_initialized`）。升级 SDK 要先跑 `session-resume`、`session-reclaim`、`sdk-pin` 测试，字段变了就改 `adoptSessionId`，否则 Hub 重启后 agent 手里的旧会话接不回来
- **迁移记录只增不改**：已发布迁移的标签和哈希在 `test/fixtures/migration-journal.json`，改旧迁移会让测试失败；新迁移追加记录同样用 `UPDATE_COMPAT_BASELINE=1`
- **数据库迁移只增不减**：只加表、加列（新列可空或有默认值）；删列、改名分两个版本（先停用，再删除）。新迁移里不能出现 `DROP`、`RENAME`、`ALTER COLUMN`
- **不推送工具列表变化**（`tools/list_changed`）：dsh 收到后会丢工具，见设计文档 12.3
- **改阶段流程、必需 section 等协议行为**：按房间的 `protocolOf(room)` 只对新房间生效，进行中的房间按原规则走完；同时升 `PROTOCOL_VERSION`
- **规则文本**（`ROOM_RULES`）可以改，`msg_wait` 会把新版本补发给在场成员；但新规则必须对拿着旧 Skill 的 agent 也成立
- **成员行为的改动要同时写进 `ROOM_RULES`**：已在房间的成员用的是进房时加载的 `member.md`，部署后只有 `rules` 能在下一次 `msg_wait` 时送到它手里；只改 `member.md` 要等它下次进房才生效。要主 agent 配合的改动（`SKILL.md`），让成员在报告里写明请求，旧版主 agent 也能照做
- **发版**：改根 `package.json` 版本（单一来源，三个 package 同步）、更新 `CHANGELOG.md`、打标签 `vX.Y.Z`、先部署测试环境并跑 `scripts/smoke.mjs`，再上正式环境；CI 的回滚检查用 `scripts/rollback-check.sh` 验证上一个标签能在新迁移过的库上运行。步骤见设计文档 5.5
- **部署前**看 `GET /api/admin/deploy-check`，选没有发言和写入的空档；平滑重启会把挂起的 `msg_wait` 正常返回
