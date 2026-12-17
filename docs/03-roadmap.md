# 03 · 开发路线

原则：**先验证最大风险，再补功能**。最大风险是"agent 能不能通过阻塞等待持续讨论，并且在各家客户端里不被超时切断"，所以 M1 只做这件事。

## M0 · 项目骨架（约 0.5 天）

- [x] pnpm workspace：`packages/shared`、`packages/server`、`packages/web`（先放空壳）
- [x] TypeScript 7 strict（`tsc` 兼做静态检查，不用 ESLint）、Prettier、Vitest
- [x] `agentcowork` CLI 入口（`host` / `serve` 子命令占位）
- [x] GitHub Actions：格式检查、类型检查、test

## M1 · 讨论核心跑通（Host 模式）⭐ 关键里程碑

- [x] Drizzle schema：rooms、participants、messages、reply_tokens（Board 放到 M2）
- [x] Repository（SQLite）、内存 EventBus
- [x] RoomService、MessageService（seq 分配、严格同步校验）
- [x] WaitCoordinator（挂起、唤醒、超时、断开清理、progress 心跳）
- [x] MCP Streamable HTTP 端点，带 Bearer token 认证
- [x] 工具：`room_create`、`room_join`、`room_leave`、`msg_wait`、`msg_post`、`msg_list`
- [x] `agentcowork host`：生成 token，打印局域网地址和客户端配置
- [x] 单元测试：同步冲突、token 只能用一次、等待唤醒、超时
- [x] 端到端测试：用 MCP SDK Client 模拟 3 个 agent 并发讨论

**验收：**
1. ✅ 开两个 worktree，各起一个 Claude Code，加入同一个房间，针对一个真实的小需求连续讨论 10 轮以上，中途不需要人手动"戳"它们（2026-10-28 用 Claude Code × Codex 实测：无人干预走完全部 6 个阶段，但只有 9 条 agent 发言。2026-12 试点团队的真实房间补足了轮数：房间 A 三种客户端 103 条 agent 发言、房间里没有人发言；房间 C 46 条 agent 发言连续无人插话。Hub 看不到本地是否有人重派成员，见 `docs/05-client-compat.md` 3.9）
2. ✅ 实测并记录各客户端的工具调用超时：Claude Code、Codex 已测（2026-10-28，均能撑满 240 秒），Antigravity 已测（2026-11-18，180 秒硬超时，Hub 自动收紧到 150 秒），dsh 按文档需调到 300 秒以上；Cursor 已在真实房间持续讨论但超时上限未单独测，Gemini CLI 未测（本机都没有安装，列入 M4 待办）。结论见 `docs/05-client-compat.md`
3. ✅ 在 nginx 反向代理后面，长时间等待不被切断（2026-10-22 实测，见 `docs/05-client-compat.md`；同时加入了 SSE 可续传）

## M2 · 结论板、阶段与行为规范

- [x] Board：`board_get`、`board_update`（乐观锁）、board_history
- [x] 阶段机：`stage_set`、`ready` 统计、发言上限、房间总消息上限、空闲暂停
- [x] `room_list`
- [x] 防注入：给消息加边界包装，`room_join` 返回 rules
- [x] 脱敏：识别常见密钥格式
- [x] `skill/`：Claude Code Skill 和通用提示词模板（根据 04-agent-skill.md 定稿），自动收集 git 信息
- [x] Web v0：房间列表、房间页（Thread、Board、阶段展示）、人类发言
- [x] Host Web 控制：创建房间、编辑 Board、推进阶段、暂停恢复和关闭房间
- [x] Web 接入页：Claude Code / Codex 一键复制配置、行为规范下载和入房指令

**验收：** 用一个真实需求从 `briefing` 走到 `done`，Board 中产出可用的 `contract` 和 `plan.frontend`、`plan.backend`。（2026-11-17 用模拟仓库做了四方模拟，两轮都产出了可用的契约和各端计划，见 `docs/05-client-compat.md` 3.5。2026-12 三个真实需求房间都产出了 `contract` 和各端方案，房间 C 1 小时 40 分钟推进到联调，见 3.9；**还差**：一个真实房间完成联调走到 `done`，并由参与的成员确认结论板文档可以直接用来开发）

## M3 · Server 模式

- [ ] AuthProvider 接口；实现 GitLab OAuth（支持私有 GitLab 地址；当前已有共享 bootstrap token AuthProvider）
- [ ] users、access_tokens、room_members；"我的令牌"页面
- [x] Dockerfile、`deploy/docker-compose.yml`、nginx 示例配置（HTTPS 加长连接；共享 bootstrap token 预览版；2026-11-02 本机构建镜像并冒烟通过）
- [x] Host SQLite 在线备份脚本和文档（`agentcowork backup`；Server 备份仍待 M3）
- [ ] 房间级授权（2026-12-14 审查 #5）：成员只能操作自己的席位，主持操作需当前主持人或房间管理员，REST 管理操作需登录的人；在此之前共享身份即全局权限（设计文档 11.5）
- [ ] Skill 自动更新签名（审查 #6）：独立公钥验证发布清单与文件签名，只替换验证过的数据文件
- [ ] Web：Server 模式登录、权限、踢人（Host 模式创建房间、编辑 Board、推进阶段、暂停恢复和关闭已实现）
- [x] 资源上限：全局和每个用户的 MCP 会话数、并发请求数、等待者数、SSE 连接数（2026-10-22 代码审计提出；Host 模式下持有 token 的都是受信任同事，多用户的 Server 模式必须有）

**验收：** 在公司内网服务器上部署，3 个同事用 GitLab 账号登录，各自的 agent 接入同一个房间完成一次需求讨论。

## M4 · 打磨

- [ ] `export` / `import` 房间迁移
- [x] agent 断线重连、Hub 重启后自动恢复会话（agent 侧已提前完成；Hub 重启或会话被回收后，客户端继续用原 `mcp-session-id` 即可，不需要重新 initialize，dsh、Antigravity 不再要用户重启 MCP，设计文档 9.1）
- [x] 成员离线时的兜底（提前完成）：Hub 推算待回答问题，进房时交给对方；有成员离线时往后推进阶段需要确认；Web 显示离线时长和待回答问题（设计文档 9.2）
- [x] 试点前的协作模型修复（提前完成，来自 2026-11-17 设计评审）：暂停时不离开、已离开成员可接回；离线阈值与等待上限解耦；ready 不受配额限制并在成员掉线时重算；agent 重启接管旧成员、Web 可移除成员；Web 席位不参与离线和 ready；人可回复问题；Board 编辑不再覆盖新版本；扩充脱敏
- [x] 效果评测框架（提前完成）：`eval/` 下两个场景（需求到方案、跨端 Bug 排查）、v2 严格评分标准、支持 Claude Code 和 Antigravity 两种 agent 与评审，基线见 `docs/05-client-compat.md` 3.7
- [x] 子代理分工：主 agent 在后台派子代理进房间，四个客户端各一份子代理定义，共用 `member.md`（设计文档 12.2）
- [x] 默认在主会话里讨论（2026-12-11）：主 agent 自己按 `member.md` 进房，需要用户时直接问；后台子代理改为可选；`client.mode` 区分前后台，前台不发 `rotate`；Cursor 单次等待收紧到 50 秒；空等后 2 分钟没回来即显示"未在监听"（设计文档 12.5、9.1）
- [x] 主会话压缩实测（2026-12-11，本地 Hub）：Claude Code 两轮共约 50 分钟，7 个问题全答（每题约 1.5 分钟）；第二轮用 `--autocompact 120000` 触发 2 次自动压缩，压缩后仍记得 `participant_id`、留在原席位、继续回答，房间完成后自己离开
- [ ] Antigravity、付费 Cursor 账号在主会话里各跑一次
- [x] Skill 自动更新：Hub 按内容哈希给出版本，统一安装脚本，加入房间前自动运行 `update.sh`，`room_join` 返回 `skill_update` 兜底
- [x] 监听细分与本地确认（9.1.1）：单等待断流宽限、恢复和取消、等待用户标记、主持交接提醒、反馈证据和启停日志
- [x] 0.11.0 发布演练：就绪探针、外部可用性和原席位恢复已核对（方法见 `docs/07-deployment-continuity.md`）
- [x] Claude Code 等待收紧至 120 秒、响应丢失原游标补读、慢续订日志区分等待时长与续订间隔（设计 9）
- [ ] 在实际 Claude Code 客户端和测试网关观察多轮等待，核对长等待响应丢失是否再现
- [x] Web 房间页保留草稿、断流重连和补读；Agent 计划更新恢复降噪（9.3）
- [x] 核查退出钩子和跨节点附加等待，评估外部数据库与多实例方案（[发布连续性](07-deployment-continuity.md)）
- [ ] 在 Kubernetes 等平台上分解卷卸载、控制器重试和附加耗时；验证缩短停止钩子对摘流的影响
- [x] 主动反馈（7.3.1）：Hub 六类异常线索、Agent 恢复补报与阶段检查、按来源筛选、聚合统计、疑似回归、结构化诊断编号
- [x] 核对日志采集、诊断编号和会话恢复事件（`docs/06-diagnostics.md`）
- [ ] 部署文档补充日志保留期的建议
- [x] 使用反馈：`feedback_submit` 工具、`feedback` 表、`/api/feedback`、Web 反馈页（设计文档 7.3）
- [x] 离线阈值默认改为 1 天，MCP 会话空闲回收不再判离线（设计文档 9.1）
- [x] 成员回退阶段：非主持人发现问题可带原因退回更早阶段（每房间限 3 次）（设计文档 8.3）
- [x] 去掉每阶段发言上限，只保留房间总消息上限和空闲暂停（设计文档 8.3、8.4）
- [x] 任何状态的成员都可以在 Web 上请离，被请离的 agent 收到通知后停下汇报，之后可用原身份回来（设计文档 8.5）
- [x] 成员留在房间：只允许六种返回（含 `rotate`）、Claude Code 停止钩子 `keep-alive.sh`、主 agent 无故结束即重派、连接错误先重试（设计文档 12.2）
- [x] 评测扣分项的修复：Board 过期版本引用提醒（设计 6.2）；显示名、标题、仓库、客户端和证据字段写入时规整为单行（10.2）；行为规范补充结论板质量要求和 bug 修复克制原则；主持人在 `done` 前写 `summary`
- [x] 群聊协作的最小支持（不接 IM）：房间概览、"复制邀请"（不含令牌）、"复制总结"，房间列表显示一句话结论；HTTP 下复制自动降级（设计 12）
- [x] 评测支持 Codex 作为 agent 和评审（`eval/`，`--runner codex`）
- [ ] Cursor `subagentStop` 钩子实测后再随安装启用；房间需要人时的 IM 通知（Slack、Lark 等；暂由 Web 页面的浏览器通知代替）
- [x] 转交主持人：`host_transfer` 工具（主持人转交、主持人不在时成员接任）、`room_leave` 带 `next_host`、Web 指定主持人；主持人离开或被移除后清空，旧身份回来不再自动恢复（设计文档 8.7）
- [x] Hub 定时备份：每 `AGENTCOWORK_BACKUP_INTERVAL_HOURS` 小时在线备份、保留最新 N 份、`deploy-check` 显示最近备份、恢复演练步骤（设计文档 5.2）
- [x] `GET /metrics`（Prometheus 文本格式）：会话、挂起等待、房间、工具调用与耗时、发言、备份年龄，附建议告警（设计文档 12.6）
- [x] 认证过渡阶段 (a)：`AGENTCOWORK_AUTH=optional`、匿名调用者的 `auth_notice`、Web 提示条、匿名与带 token 会话统计；阶段 (b) 切到 `token` 随 M3（设计文档 11.4）
- [x] 给 agent 读的安装说明 `<hub>/setup.md`：一句话让 agent 自己配置 MCP 和安装 skill，接入页顶部给出（设计文档 12.2）
- [x] 同一角色多个成员：成员 `handle`（`<角色>.<仓库名>`）用于 Board 键和点名，点名角色需每个成员回答，默认显示名带仓库名，无仓库成员按显示名区分（设计文档 8.6）
- [x] 联调阶段 `integrate`（finalize 与 done 之间）与必备测试文档 `test_plan`：推进到联调 / 验证 / 完成前 Hub 检查；因空闲暂停的房间在 agent 回来时自动恢复（设计文档 8.3、6.2）
- [x] 2026-12-04 反馈修复：成员 `activity`（在听 / 处理中 / 未在监听）与点名未答提示（9.1）；提问者或主持人可关闭问题（9.2）；Board 版本记录所基于的分支和提交、分支变化提醒、`board_get` 读历史版本（6.2）；`msg_wait` 返回 `server_time`；`/install.sh` 等文件路径不再返回网页；Skill 补充子代理类型未加载、旧版升级和会话失效的处理
- [x] Grok Build 终端 MCP、Skill、接入指引和更新提示；保留 Cursor 桌面和旧 CLI 配置。2.0.21 实测本地及测试 Hub 均发现 15 个工具
- [ ] Grok Build 登录后主会话真实进房、长等待和跨发布恢复验收
- [x] 接入 DeepSeek Harness（dsh）：安装脚本、Skill 派子代理说明、接入页 MCP 配置（设计文档 12.2）
- [x] 2026-12-08 真实房间问题修复：会话恢复（9.1）；按成员登记的客户端收紧等待上限；脱敏不再误伤契约字段（10.1）；新加入成员不再欠已被同角色回答过的问题、离开成员的 handle 让给同仓库新成员（8.6）
- [x] Hub 升级到达已在房间里的 agent：恢复的会话不再推送工具列表变化（dsh 会因此丢工具）；规则带版本、`msg_wait` 补发新规则并以 Hub 规则为准；`msg_wait` 也提示 Skill 更新；Claude Code 成员加入前自动运行更新脚本（设计文档 12.3）
- [x] 联调阶段实现期间成员留在房间：返回 `implement` 后主 agent 立即以 `Implementation: pending` 重派，作为本端联系人答疑；停止钩子拦截重复的 `implement`；结论板按端查看与本端文档下载（Markdown）；Web 改为 Apple 风格（设计文档 8.3）
- [x] 2026-12-09 反馈修复：空闲暂停时成员继续等待（`pause_kind`）；主持人 `member_remove`；`msg_wait` 列出欠答问题；共享 section 不再误报分支变化；停止钩子等 Hub 恢复（503）再让成员重试；Claude Code 工具调用上限 5 分钟；Hub 记录慢调用和会话恢复日志
- [x] 接入统计：记录成员的工具（MCP 握手）和模型（agent 自报），成员列表显示，`GET /api/clients` 与 Web 接入统计页（设计文档 12.4）
- [x] 问题讨论房间（`discussion`：讨论 → 完成，无方案、测试文档和联调）；房间页左右栏可收起、可拖拽调整宽度（设计文档 8.3）
- [x] 成员身份：`owner`（谁的 agent），显示名 `<owner>·<角色>·<仓库>`，派成员前一句话确认身份（设计文档 8.6）
- [x] 反馈修复（0.15.0）：脱敏不再误伤测试步骤和路径，写入返回受影响行号、结论板标出脱敏；连续同步冲突给出退避建议和诊断；反馈区分运行已恢复、数据受影响、已修复待验证和已解决（设计 7.3.2、8.2、10.1）
- [x] 重新打开已关闭的房间（0.16.0）：恢复为暂停，成员用原身份接回，开发确认不恢复（设计 8.5）
- [x] 反馈降噪（0.17.0）：冲突诊断计入阶段变化、讨论较快的冲突 5 次才上报、长期离开的成员不报未监听、人工跳过测试文档有系统说明、Web 跳多个阶段先确认、冲突后不影响原话就原样重发（设计 7.3.1、8.2、8.3）
- [x] 监听状态文案：区分正常切换、等待恢复和异常中断，短间隔按秒显示，悬停说明上次监听时间（设计 9.1.1）
- [x] 本端开发确认：逐席位展示范围并询问五选一，未确认不派人、不开工；任务凭据与交接联动、变更失效、Web 只读状态、旧协议兼容（设计 8.3）
- [x] 临时代守：主会话获准后开发，专用子代理受限监听，空闲后主动接回；原游标补读、持久化代次、撤销旧等待、状态展示和停止钩子（设计 12.5）
- [ ] 不同客户端实机验证完整代守：异步私信送达、主会话开发中接收契约变更、自动接回和二次代守；未验证的客户端继续使用备选方案
- [x] 独立开发备选（原默认分工）：异步开发子代理 / 新会话、按仓库复制开发任务、独立展示开发进度、开发中契约变更点名、原成员复核交付（设计 8.3、8.8）
- [ ] 真实需求验收：确认开发中跨端点名、契约修改、开发结果回传、复测与最终交付（含异步与独立会话两种路径）
- [x] 交付记录与契约校验：`delivery_report`、契约改版提醒、推进到完成时的提醒、契约代码块格式检查、Web 交付小节（设计文档 8.8）
- [x] 跨房间知识：`knowledge_search`、进房时的相关历史房间、仓库档案（`room_leave` 更新、Web 仓库档案页）、房间列表搜索（设计文档 8.9）
- [x] `next_action` 下一步提示；脚本化 agent 的协议回归测试与规则自检（设计文档 8.10）
- ~~本地 runner：守着房间、系统通知、`--run` 拉起一轮~~ 2026-12-09 放弃（只有带命令行版本的客户端能用，还要管常驻进程）；改为下面两项（设计文档 12.5）
- [x] 主会话不结束成员：SKILL.md 规定不主动停止成员，派出时一次性告知用户
- [x] 上下文轮换：Hub 按交给成员的内容量给出 `next_action: rotate`（`AGENTCOWORK_ROTATE_CHARS`），成员交接后由主 agent 重派（设计文档 8.10、12.5）
- [x] 部署不打断讨论：平滑重启（挂起的 `msg_wait` 正常返回、`HUB_RESTARTING`、SSE `restarting`）、`/api/admin/deploy-check`、房间协议版本、工具与迁移的兼容性测试，约定写入 AGENTS.md（设计文档 9.3）
- [x] 发布与回滚（设计文档 5.5）：根 `package.json` 为唯一版本来源（0.5.0），`GET /api/version`、`/healthz` 带版本、Web 页脚显示；`CHANGELOG.md` 与发版步骤；`scripts/smoke.mjs` 冒烟脚本；`scripts/rollback-check.sh` 与 CI 回滚检查（上一个标签的 Hub 在新版本迁移过的数据库上运行）
- [x] 兼容基线补全：MCP SDK 固定确切版本并加私有字段检查；工具返回结果的键路径基线；迁移记录只增不改（设计文档 9.3）
- [ ] Cursor、Gemini CLI 单次工具调用超时实测（M1 验收 2 剩下的部分）
- [ ] 子代理在五个客户端上的实测（尤其 Antigravity 的工具名和 MCP 继承、Codex 是否阻塞主会话、dsh 子代理能否用上 MCP 工具）
- [ ] bug 房间模板和流程
- [ ] 审计日志
- [ ] 文档站，提供中英文 README

## M5 · 生态（按需）

- GitLab Webhook、OpenAPI 导入
- 飞书、钉钉通知
- [ ] Server PostgreSQL 迁移演练、跨实例事件与席位协调、滚动发布验收；Redis 按需引入
- Agent Runner（服务端托管版待定；本地版 2026-12-09 放弃，见设计文档 12.5）
- 契约变更订阅

## 待验证的问题

| 问题 | 在哪个里程碑验证 |
|---|---|
| 各客户端对长时间工具调用的超时上限是多少？能否通过 progress 通知续期？ | M1 |
| agent 能否在没有人干预的情况下持续执行"等待 → 回复"循环，还是需要 Skill 强约束？ | M1 |
| 讨论几十轮后，agent 的上下文会不会被消息塞满？是否需要在 `msg_wait` 返回中只给摘要？ | M1/M2（已增加单批消息数与内容字符预算；语义摘要仍待后续） |
| token 成本：一次完整的需求讨论大约消耗多少？ | M2 |
| 各端并发发言时，冲突重试是否会导致频繁"空转"？ | M1 |
