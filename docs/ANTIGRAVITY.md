# Antigravity CLI（agy）作为 CoAgent worker — 设计

> 状态：设计已定（2026-11-27 grilling，2026-12-02 spike 后修订）；CoAgent 侧已实现，fork patch A 已完成并通过审查，e2e 待做。
> 前置：CloudCLI fork `1.37.11-coagent.10`（patch A 见 `patches/0009`–`0012`，修复见 `0013`–`0024`）；agy ≥ 1.5.12（spike 用 1.5.21）。
> 参考实现：T3 Code `packages/provider-acp` 与 Antigravity 适配器（MIT，移植须保留版权声明）。

## 1. 范围

- agy 既可做 **worker**（coder / reviewer / tester 等），也可做 lead（见 §13）；coagent skill 通过
  `~/.agents/skills` 与 Codex 共享。
- 默认角色映射不变；只有 `spawn_agent` / `handoff_agent` 显式指定 `provider: 'antigravity'`，或在 tab 里改了角色映射时才用 agy。
- 不改用 T3 Code：CoAgent 的计划/合并门、diff 审查、额度暂停续跑、handoff 是 T3 Code 没有的。

## 2. 架构

```
lead (claude|codex) ──MCP──▶ coagent shim ──HTTP──▶ broker
                                                     │ POST /api/agent {provider:'antigravity'}
                                                     ▼
                                     CloudCLI ACP provider (fork patch A)
                                                     │ stdio JSON-RPC (ACP v1)
                                                     ▼
                                                 agy acp ──stdio MCP──▶ coagent shim（全局注册）
```

- **fork patch A**：CloudCLI 新增通用 ACP provider，agy 是第一个预设（启动命令 `agy acp`）。auth / models / sessions 三块按预设实现；会话、流式输出、权限请求走 ACP 通用逻辑。
- 原计划的 patch B（`/api/agent` 按会话注入 `mcpServers`）**已删除**，见 §4。
- agy 二进制只从 PATH 或配置的 binaryPath 读取，不代管下载。agy 会在后台自更新，provider 每次启动都检查版本（≥ 1.5.12）。

## 3. Spike 结论（2026-12-02，agy 1.5.21，测试账号 Google AI Pro）

脚本：`scripts/spike/acp-spike.mjs`（用法见 `scripts/spike/README.md`）。单会话，全程无并发。

| 项 | 结论 |
|---|---|
| `initialize` | `agentInfo.name = "Antigravity ACP Server"`；`loadSession: true`；`sessionCapabilities` 含 `resume`、`load`、`close`、`list`、`additionalDirectories`；**未声明 `mcpCapabilities.http`**；`authMethods` 为 `oauth-personal`、`oauth-business`、`gemini-api-key`、`agent-platform`。 |
| `session/new` 的 stdio `mcpServers` | 生效。MCP 进程能收到注入的 `env`，工具名显示为 `mcp_<server>_<tool>`。每次 `tools/call` 的 `_meta` 都带 `antigravity.google/conversation_id`（= ACP sessionId）、`root_conversation_id` 和 `artifacts_dir`。 |
| 环境变量 | agy 把**父进程的环境变量**原样传给 MCP 子进程（spike 里 `CLAUDE_CODE_SESSION_ID` 泄漏了进去）。 |
| 续接 | 杀掉进程、新起进程后 `session/resume` 成功，上下文保留，MCP 重新拉起。 |
| 模式 | 只有 `default`、`accept-edits`、`plan`，**没有 yolo**。也可以通过 `configOptions` 的 `mode` 设置。 |
| 权限请求 | `session/request_permission`，选项只有 `allow`（`allow_once`）和 `deny`（`reject_once`）。MCP 调用和 `run_command` 会请求权限。`default` 模式下 `write_file` **不会**请求权限，目录不在 `trustedWorkspaces` 里也一样（patch A 复测确认，是 agy 自身行为）。因此对 agy 来说，`default` 只拦得住执行命令和调用 MCP，拦不住改文件。 |
| 工具种类 | `read_file:read`、`write_file:edit`、`run_command:execute`、`mcp_*:other`。agy 直接读写磁盘，不经过客户端的 `fs/*`。 |
| 用量 | `session/prompt` 的响应带本轮账单：`inputTokens`、`outputTokens`、`cachedReadTokens`、`cachedWriteTokens`、`thoughtTokens`、`totalTokens`，可直接累加（和 Codex 一样）。另有 `usage_update` 推送上下文占用（used / size，上限 1,048,576）。 |
| 模型 | 只有 Gemini 4 Hydrogen；思考强度用 `configOptions.thought_level`（low / medium / high / xhigh）。`session/new` 的 `_meta.antigravity.tier` 返回账号等级。 |
| 凭据 | 有可用的 OS keyring 时，agy 会把 token 存进 keyring（日志 `ChainedAuth: authenticated via keyring`），只有 keyring 不可用时才写文件 `~/.gemini/antigravity-cli/antigravity-oauth-token`。spike 时 token 在文件里，后来由 CloudCLI 启动的 agy 迁进了 keyring，文件随之消失。所以不能用文件是否存在来判断登录状态（见 §11）。 |
| 额度错误 | 未触发，格式未知（§7）。 |

## 4. 调用者识别

- agy 用和 Codex 一样的方式识别：把 coagent shim 注册进 agy 的全局 MCP 配置 `~/.gemini/config/mcp_config.json`（由 broker 的注册流程管理，和 Claude、Codex 一样带所有权标记，可注销）。shim 读 `_meta["antigravity.google/conversation_id"]` 作为 `providerSessionId`。
- **识别优先级必须改**：agy 的 `_meta` → Codex 的 `_meta` → `CLAUDE_CODE_SESSION_ID`。原因是 agy 会把父进程的 `CLAUDE_CODE_SESSION_ID` 传给 MCP，按现在的顺序会被认成 Claude 会话。
- 代价：用户手动开的 agy 会话也能看到 coagent 工具，和 Claude、Codex 现状一致。以后 agy 做 lead 时可以直接用。

## 5. 权限、会话与用量映射

- 权限模式：`default` → `default`；`acceptEdits` → `accept-edits`；`plan` → `plan`；`bypassPermissions` → 以 `default` 运行，由 provider 对每个 `request_permission` 自动回复 `allow`。走 patch 0003 的 permissionMode 能力表。
- 非 bypass 模式下，权限请求转给 CloudCLI 现有的会话审批界面。
- effort → `thought_level`；model 通过 `configOptions.model` 设置。
- 继续会话和额度暂停后续跑都用 `session/resume`，不用 `session/load`（load 会重放工具调用）。
- 用量：本轮账单写入 CoAgent 已有的按轮用量汇总；`usage_update` 作为上下文占用。

## 6. 认证、风险提示与并发

- 登录由 agy 自己完成，CloudCLI 和 CoAgent 一律不碰 token，也不复制 token 文件到别的机器。不做多账号轮换。
- 用 OAuth 订阅账号的 agy worker **允许**（用户接受风险），但每个 run 第一次 spawn agy 时，在工具返回和 tab 里各提示一次：「Google 条款可能将此用法视为第三方 agent 循环，存在封号风险；建议改用 API key 实例。」
  - 依据：Google 工作人员 2026-11-09 的论坛回复说明，不得用于无人值守自动化，也不得把 agy 作为子 agent 放进第三方 agent 循环；10 月的回复建议在云服务器上一次只跑一个 agy 任务。
- 每个 provider 的并发上限可配置，agy 默认 1。超出上限时 `spawn_agent` 直接拒绝，并提示 lead 先 `wait_for_agents` 再重试，不排队。
- 在 tab 里可以整体开关某个 provider 是否参与协作；`spawn_agent` / `handoff_agent` 可以给单个 worker 指定 model、permissionMode、effort。
- `spawn_agent` 和 `handoff_agent` 的 provider 枚举加上 `antigravity`。

## 7. 未决事项

- ~~`default` 模式下 `write_file` 不请求权限~~：已确认是 agy 自身行为，与 `trustedWorkspaces` 无关（§3）。需要限制 agy 改文件时只能用 `plan` 模式或只读角色。
- 额度错误的格式：e2e（§9）里没有触发，仍然未知。等真实碰到时从 `~/.cloudcli/acp-sessions/<session>.jsonl` 采集，再写进 `src/broker/quota.ts` 的分类。
- ~~patch A 后台续跑~~：已实现（进程退出立即失败、30 分钟兜底）。
- **agy 的查找路径**：官方安装脚本把 agy 装在 `~/.local/bin`，但 systemd 运行的 CloudCLI 的 PATH 里没有这个目录。patch A 目前只查 PATH 和 `ANTIGRAVITY_BINARY_PATH` / `AGY_BINARY_PATH`。本机的临时办法是 `/usr/local/bin/agy` → `~/.local/bin/agy` 的符号链接。后续给 patch A 加一个 `~/.local/bin/agy` 兜底，并在 README 里写明这两个环境变量。
- agy 的后台任务会在 turn 结束后唤醒 agent 继续回复（T3 Code 的 `enablePostSettleContinuation`）：patch A 要处理没有对应 prompt 的回复，并设兜底超时。

## 8. 实施顺序

1. ~~Spike~~（2026-12-02 完成）
2. ~~CloudCLI fork patch A~~：通用 ACP provider 加 agy 预设（2026-12-02，`/data/projects/cloudcli-fork-acp` 的 `feat/acp-provider`，审查通过；曾发布安装分支 `coagent/v1.37.11-coagent.8`）。后续 ACP 工厂重构在 `refactor/acp-provider-factory`，待出新的安装分支并完成 agy 回归。
3. ~~CoAgent 侧~~（2026-12-02，run `r-f3b418`，合并为 `381779d`）。额度错误分类仍待采集。
4. ~~e2e~~：Claude lead → agy coder → Codex reviewer → merge（2026-12-03 通过，见 §9）。
5. patch A 提交上游 PR（在 e2e 通过之后）。

## 9. e2e 结果（2026-12-03，run `r-f3b418`，PASS）

环境：CloudCLI `1.37.11-coagent.8`，CoAgent main `92f9874`，agy 1.5.21（OAuth，Google AI Pro 测试账号）。全程只有一个 agy 会话。

- 任务：agy coder（`coder-817f3b`）在 CHANGELOG.md 里写 Unreleased 段。Codex 审查第 1 轮 BLOCK 1 条（描述了一个 tab 里并不存在的按角色 provider 设置），agy 返工后第 2 轮 PASS。合并为 `758bc38`。
- **ToS 风险提示**：`spawn_agent` 的返回里附带了一次，同时写入了 `provider_warning` 事件。
- **调用者识别**：agy 两次都通过 coagent MCP 的 `report_result` 汇报，broker 都正确识别成了 `coder-817f3b`（`_meta` 里的 conversation_id → `provider_session_id`），也没有被泄漏进来的 `CLAUDE_CODE_SESSION_ID` 误认。
- **续接**：返工的审查意见通过同一个会话送达（`session/resume`），agy 保留了之前的上下文。
- **用量**：两轮都记成 `usage_kind = turn`。第 1 轮输入 47,757、输出 4,322、缓存读 261,091，上下文占用 33,662 / 1,048,576；第 2 轮输入 19,548、输出 2,582，上下文占用 40,623。上下文快照没有覆盖账单。
- **权限**：没有指定 permissionMode，按 `/api/agent` 默认的 `bypassPermissions` 运行（以 `default` 模式运行并自动允许），命令和 MCP 调用都没有卡住。
- **耗时**：两轮各约 55 秒。
- **发现的问题**：第一次 spawn 失败，报错 `Antigravity CLI (agy) is not installed`，原因是 systemd 服务的 PATH 里没有 `~/.local/bin`（§7）。加了符号链接后用 `send_message` 让同一个 worker 继续，成功了。
- **未覆盖**：额度错误格式；在 `default`、`acceptEdits`、`plan` 模式下，权限请求能否走 CloudCLI 的审批界面（这次是 bypass）；agy 做 lead。

## 10. coagent.9 修复（2026-12-03）

打开 agy 会话时聊天界面崩溃：`TypeError: Cannot read properties of undefined (reading 'trim')`。用无头浏览器复现后，查出以下问题，修复在 fork 分支 `fix/acp-chat-history` 上（已 cherry-pick 到 `feat/acp-provider`），安装分支为 `coagent/v1.37.11-coagent.9`：

- ACP 的 `tool_result` 把内容放在嵌套的 `toolResult.content` 里，而 CloudCLI 的约定是放在顶层 `content` / `isError` / `toolUseResult`。前端拿到 `undefined` 后崩溃。现已改为顶层字段，回放旧 jsonl 时兼容旧格式；前端对缺失的 content 和 toolName 也做了兜底。
- `provider.routes.ts` 的 `parseProvider` 白名单里没有 `antigravity`，导致 `/api/providers/antigravity/models`、`active-model` 等接口返回 400。
- token-usage 接口对 agy 会话返回 404。现改为从 `~/.cloudcli/acp-sessions/<id>.jsonl` 读取上下文占用和最近一轮的账单；文件不存在时返回空用量。
- 同一个工具会显示成 2–3 张重复卡片：非终态的 `tool_call_update` 不再新建 tool_use，历史记录按 toolId 合并，实时消息原地合并并保留原来的 toolName。
- 回复的 provider 标签被显示成 "Claude"，现在由共享的 `getProviderLabel` 生成。
- agy 的查找顺序改为：环境变量 → PATH → `~/.local/bin/agy`（§7 的待办）。补了 `default` 模式下权限审批的测试。

## 11. coagent.10：登录状态与图标（2026-12-03）

- **问题**：设置页一直显示「未连接」。原因是 patch A 通过凭据文件是否存在来判断登录，但 agy 已经把 token 迁进了 keyring，文件不存在了。
- **改法**：直接问 agent。启动一次 `agy acp`，依次调用 `initialize`、`session/new`（不发 prompt，不消耗额度）；能拿到 sessionId 就算已登录，同时从 `_meta.antigravity.tier.name` 读出套餐名，作为账号身份显示，再调用 `session/close`。顺带用这次结果刷新模型列表。并发请求共用同一次探测；已登录的结果缓存 5 分钟，未登录只缓存 15 秒，方便登录后很快刷新。实测 1.7 秒，返回 `Google AI Pro · Trial`。
- CLI 版本旁的说明原来写的是「随 CloudCLI 一起提供」，这不对：agy 由用户自己安装，并在后台自动更新。现在改为「由你自行安装，会在后台自动更新」（`selfUpdating`）。
- **工具卡片一直显示 Running**：卡片最后一次上报的状态是 `in_progress`，而前端的 `deriveToolStatus` 会优先采用上报的状态。现在实时显示时，终态更新会先发一条只带状态的 tool_use，再发结果；读取历史记录时，用对应结果的状态更新旧记录里卡片的状态。
- **图标**：换成 Antigravity 官方标志，来自 lobe-icons（MIT 许可，署名写在 SVG 里）。SVG 里的 mask 和 filter 使用固定 id，内联后同一页面会出现重复 id，所以作为静态文件 `/icons/antigravity.svg` 引用。

## 12. coagent.12：用量额度与空白会话（2026-12-03）

- **额度**：`agy -p /usage --output-format json` 和 `/credits` 是 agy 自带的只读斜杠命令，在 print 模式下由 agy 直接作答。返回里 `num_turns: 0`、token 全为 0，也不保存会话，所以不消耗额度。`/usage` 按模型组列出 5 小时和每周两个桶，给的是剩余比例（`remaining_fraction`）和 `reset_time`；`/credits` 给 `remaining_credits`。设置页的用量面板把剩余比例换算成已用百分比，结果缓存 60 秒，单次读取约 2.7 秒。
- **本机统计**：agy 自己的会话记录是 protobuf，不解析。CloudCLI 在 `~/.cloudcli/acp-sessions/*.jsonl` 里为每轮写了一条带 token 数的 `token_budget` 状态，统计只汇总这些，所以只包括通过 CloudCLI 运行的会话。
- **空白会话**：agy 会把每个 ACP session 都存成会话，即使一轮都没跑，`session/close` 之后也不会删除。所以 §11 的登录探测每次都会留下一个约 416 KB 的 “(untitled)” 会话。现在探测结束、等 agy 进程退出后，用 `agy conversations clean --yes <sessionId>` 删掉它；删除失败不影响探测结果。已手动清理之前留下的 5 个空白会话。

## 13. agy 作为 lead（设计，2026-12-08）

用户要求 agy 会话也能当 lead。现有链路大部分已经通用：

- **识别**：`submit_plan` 时 shim 从 `_meta["antigravity.google/conversation_id"]` 取出会话 id，broker 用它在 CloudCLI 的 `sessions.provider_session_id` 里找到 app 会话（agy worker 已经验证过同一条路径）。
- **唤醒**：lead 结束一轮后，broker 用 `/api/agent` 带 app 会话 id 发起新一轮，ACP 侧走 `session/resume`，和给 agy worker 送返工意见相同。
- **skill**：agy 读 `~/.agents/skills`，与 Codex 的 coagent skill 同一目录，agy 已能看到 coagent skill。
- **审批**：ACP 没有 MCP elicitation，agy lead 和 Codex lead 一样，计划和合并审批走 CoAgent tab（`inlineApproval` 不设）。

### 13.1 Spike：长时间工具调用（`scripts/spike/acp-long-call.mjs`，agy 1.5.25）

lead 在 `wait_for_agents` 里最长挂 30 分钟（shim 的 `WAIT_LIMIT_MS`），每 60 秒发一次进度通知。

| 场景 | 结果 |
|---|---|
| 60 秒调用，ACP 注入的 MCP 服务器 | 成功。agy 在 `_meta` 里带 `progressToken`。 |
| 40 分钟调用，ACP 注入 | **3 分钟时被 agy 掐断**：`MCP tool call to server "longprobe" timed out after 3m0s: context deadline exceeded`，并发 `notifications/cancelled`。期间 8 次进度通知没有延长超时。 |
| 4 分钟调用，ACP 注入条目带 `timeoutSeconds` | 仍 3 分钟超时：ACP 的 `McpServer` 不认这个字段。 |
| 4 分钟调用，全局 `~/.gemini/config/mcp_config.json` 条目带 `timeoutSeconds: 1200` | 成功。 |
| 32 分钟调用，全局条目 `timeoutSeconds: 7200` | 成功，期间 95 次进度通知，没有其它上限。 |
| 全局条目加 `trusted: true` | 不影响权限：每次 MCP 调用仍发 `session/request_permission`。 |

结论：agy 的 MCP 工具调用默认 3 分钟超时，进度通知不续期；全局配置里每个服务器的 `timeoutSeconds` 可以调大。CoAgent 注册进 agy 全局配置的 coagent 条目要加 `timeoutSeconds: 7200`（与 Codex 的 `tool_timeout_sec`、Claude 的 `timeout` 一致）。

权限：agy 对每个 MCP 工具调用都请求权限，配置里没有可免批的字段。broker 唤醒 lead 的轮次按 `/api/agent` 默认的 `bypassPermissions` 运行（以 `default` 运行并自动允许），不受影响；用户在聊天里直接驱动的 agy lead 若不是“跳过权限”模式，每个 coagent 工具调用（含 `wait_for_agents`）都要手动批准一次。文档建议 agy lead 会话开启跳过权限。

### 13.2 决定（2026-12-08，用户）

- agy lead **不计入** agy 的并发上限：上限只统计 worker，agy lead 加一个 agy worker 就是同时两个 agy 会话。
- agy 会话成为 lead 时提示一次 ToS 风险，和 agy worker 共用“每个 run 一次”的记录（`provider_warning` 事件）。

### 13.3 改动（代码与测试已实现；e2e 待做）

1. `registration.ts`：`mcp-json` 类注册写入 `timeoutSeconds`（由描述表给出字段名），已有的自有条目在下次注册时自动升级。
2. `submit_plan`：lead 的 provider 有 `tosWarning` 时调用 `markProviderWarning`，提示附在返回里。
3. 文案：tool-router 识别失败提示、tab 引导语、skill、README、本文 §1 中“lead 仍是 Claude 或 Codex”的说法。
4. 测试：注册条目含 `timeoutSeconds`、agy 会话可 `submit_plan` 成为 lead 并收到一次风险提示。
5. e2e：用户在 CloudCLI 里开一个 agy 会话，让它用 coagent 派一个 Claude/Codex worker 完成小任务并合并；覆盖 `wait_for_agents` 超过 3 分钟的等待和 tab 审批。
