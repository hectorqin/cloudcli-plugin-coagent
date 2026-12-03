# Antigravity CLI（agy）作为 CoAgent worker — 设计

> 状态：设计已定（2026-11-27 grilling，2026-12-02 spike 后修订）；CoAgent 侧已实现，fork patch A 已完成并通过审查，e2e 待做。
> 前置：CloudCLI fork `1.37.11-coagent.8`（含 patch A，见 `patches/0009`–`0012`）；agy ≥ 1.5.12（spike 用 1.5.21）。
> 参考实现：T3 Code `packages/provider-acp` 与 Antigravity 适配器（MIT，移植须保留版权声明）。

## 1. 范围

- agy 本期只做 **worker**（coder / reviewer / tester 等），lead 仍是 Claude 或 Codex。不给 agy 注册 coagent skill。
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
| 凭据 | 文件存储：`~/.gemini/antigravity-cli/antigravity-oauth-token`（0600），不需要 D-Bus keyring，后台服务能直接用。 |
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
- 额度错误的格式：e2e 阶段从日志采集，再写进 `src/broker/quota.ts` 的分类。
- agy 的后台任务会在 turn 结束后唤醒 agent 继续回复（T3 Code 的 `enablePostSettleContinuation`）：patch A 要处理没有对应 prompt 的回复，并设兜底超时。

## 8. 实施顺序

1. ~~Spike~~（2026-12-02 完成）
2. ~~CloudCLI fork patch A~~：通用 ACP provider 加 agy 预设（2026-12-02，`/data/projects/cloudcli-fork-acp` 的 `feat/acp-provider`，审查通过；安装分支 `coagent/v1.37.11-coagent.8`，worktree `/data/projects/cloudcli-fork-c8`）。
3. ~~CoAgent 侧~~（2026-12-02，run `r-f3b418`，合并为 `381779d`）。额度错误分类仍待 e2e 采集。
4. e2e：Claude lead → agy coder → Codex reviewer → merge。
5. patch A 提交上游 PR（在 e2e 通过之后）。
