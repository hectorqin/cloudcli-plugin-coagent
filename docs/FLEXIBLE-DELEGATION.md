# 灵活委派（delegate）方案

> 状态：定稿（2026-12-08），已吸收 Claude（产品/交互）与 Codex（状态机/架构）联合评审意见并经用户确认。
> 来源：[CODEXHOST-LEARNINGS.md](CODEXHOST-LEARNINGS.md) 方向 A。
> 基线：CoAgent `fd26780`（v0.6.0）；CloudCLI 1.37.12 / fork `coagent/v1.37.12-coagent.16`（配套补丁 `0034`、`0035` 落地后为 `coagent/v1.37.12-coagent.17`）。

## 1. 目标与非目标

**目标**：在任意 CloudCLI Claude/Codex/Antigravity 会话里，不写计划、不等审批，一句话把一件事交给另一个 provider；之后可以等、可以稍后看、也可以不管。需要正式推进时再原地升级为带关卡的 run。

**非目标**
- 不改变现有 `submit_plan` → `spawn_agent` 主流程、合并/预算关卡、额度暂停续跑。
- 一期不做 worker 再委派（原 A3）、讨论模式（方向 B）、自定义角色文件（C2）、共享记忆（C1）。
- 一期不读写 run 以外的任意会话（原 A2）且不强杀正在跑的轮次（C3 `abort`），均放到第二期（依赖 fork）。

## 2. 用户视角

```
用户：让 codex 审一下 src/broker/merge.ts 的冲突处理
Claude：delegate(task=…, provider=codex, role=reviewer)          ← 立即返回 helper id、选定理由与 tab 链接
        …继续和用户干别的…
        [coagent] codex·reviewer-3f2a 完成（只读）：…             ← 空闲时简短转述，不擅自继续动作
用户：那就照它说的改，交给 agy 写
Claude：delegate(task=…, provider=antigravity, write=true)       ← 独立 worktree，完成后 request_merge
        合并关卡展示完整 diff（标注“未经 agent 审查”）             ← 用户二选一：“直接合并”或“先让另一 provider 审查”
```

- 显式前缀 `#claude`、`#codex`、`#agy`、`#antigravity`（及 `#provider:model`）写进自动触发 skill，由模型解析；仅消息开头且后接空格或 `:` 时生效，不扫描代码块或正文中间（避免误触发）。配套 CloudCLI 插件扩展点提供输入框 `#` 实时补全（补全 agent 与动态模型列表）。
- 一个会话的所有委派归在同一个 **ad-hoc run** 下，在 CloudCLI 侧边栏与 CoAgent Tab 中均以**会话树**展示（无计划区）。
- 想静默执行、事后再看时可传 `notify: 'none'`（结果留 tab 和 inbox，不主动打断主会话）。

## 3. 设计

### 3.1 Run 的种类与状态机

`runs` 新增列：
- `kind TEXT NOT NULL DEFAULT 'planned'`，取值 `planned | adhoc`（可扩展，未来支持 `discussion`；迁移后老数据为 `planned`）。
- `upgrade_status TEXT NOT NULL DEFAULT 'none'`，取值 `none | pending`（仅 `adhoc` 升级审批期间为 `pending`，不与 `plan_status` 混用）。
- `adhoc_idle_since INTEGER`（持久化空闲起始时间戳，见 3.7）。

| | planned（现有） | adhoc（新） |
|---|---|---|
| 创建 | 首次 `submit_plan`/`spawn_agent` 提升为 lead（`tool-router.ts:87-91`） | 首次 `delegate` 提升为 lead，`plan_status = 'none'`；数据库约束 + 事务内 get-or-create 防止并发首次 `delegate` 创建双 run |
| 派 worker | `spawn_agent` 要求 `plan_status='approved'`；`delegate` 仅允许只读 | `delegate`，无计划关卡；拒绝 `spawn_agent` |
| 投递策略 | 默认 `batch`（全部 worker 结束后一次性投递） | 默认 `each`（每个结果在 lead 空闲时单独投递），可选 `none`（静默留 inbox/tab） |
| 可写合并 | 必须先 `request_review` 通过（或显式 `skip_review`） | 可直接进合并关卡，由用户在关卡上选择「直接合并」或「先让另一 provider 审查」 |
| 结束 | tab 手动结束 | 空闲自动结束（默认 120 分钟，见 3.7）或 tab 手动结束 |

### 3.2 `delegate` 在各状态下的行为

| 调用方状态 | 行为 |
|---|---|
| 不在任何未 ending 的 active run | 原子 get-or-create 创建 `adhoc` run，调用方成为 lead，派出 helper |
| `adhoc` run 的 lead（`upgrade_status = 'none'`） | 在同一 run 下派出 helper（只读或可写） |
| `adhoc` run 的 lead（`upgrade_status = 'pending'`） | **拒绝**：“正在等待升级计划审批，请先完成审批或拒绝后再委派” |
| `planned` run 的 lead，`plan_status = 'approved'` | **仅允许只读 helper**；可写任务请用 `spawn_agent`（避免两套写入口重复） |
| `planned` run 的 lead，`plan_status ∈ {none, pending, rejected}` | **拒绝**：“计划尚未批准，不能委派；请先完成计划审批” |
| 任何 run 的 worker | **拒绝**（A3 暂不做） |

`spawn_agent` 在 `adhoc` run 中：**拒绝**，提示“使用 `delegate`，或先 `submit_plan` 升级为计划 run”。

### 3.3 工具定义、默认 provider 与模型校验

```ts
delegate({
  task: string,                 // 自包含的任务描述
  provider?: 'claude' | 'codex' | 'antigravity',
  role?: 'helper' | 'reviewer' | 'planner' | 'coder' | 'tester', // 一期仅开放内置角色；默认见 3.4
  write?: boolean,              // 仅在不传 role 时作为简写；默认 false
  model?: string,               // 与 spawn_agent 相同校验并透传给 CloudCLI（支持 #provider:model）
  effort?: string,              // 显式参数支持，但不做 #provider:model:effort 语法
  permissionMode?: 'bypassPermissions' | 'default' | 'acceptEdits' | 'plan',
  wait?: boolean,               // 默认 false
  notify?: 'each' | 'none',     // 默认：adhoc 为 'each'，planned 忽略并沿用 'batch'
})
```

- **默认 `provider` 优先级**（先确定有效角色，再解析 provider）：
  1. 显式传入的 `provider`；
  2. 设置项 `delegateDefaultProvider`（或 `roleProviders[effectiveRole]`）；
  3. **与调用方不同**、且未处于额度暂停、未超并发上限的可用 provider（按固定顺序选取）；
  4. 调用方自身 provider。
  - 若目标 provider 处于额度暂停或已满并发上限（例如 Antigravity 默认 `defaultCap = 1`），**直接报错并列出当前可用的替代 provider**，不派出一个会长时间干等的 helper。
- **模型参数（`#provider:model`）**：由模型解析前缀中的 `:model` 填入 `model`；broker 校验其为合法非空字符串（复用 `workerConfig`）并透传给 CloudCLI `POST /api/agent`（coagent.16 动态模型列表在宿主侧生效）；若宿主拒绝未知模型，透传错误提示。一期不做模糊匹配，不扩展 `:effort` 前缀写法。
- **返回值**：`{ id, role, provider, providerReason, writable, branch?, notify, tabUrl, userSummary }`。
  - 此时 CloudCLI 尚未回传 `session-id`（`turns.ts:221` 之前），**只返回 `tabUrl`**，会话链接在 tab 与后续投递中出现。
  - 统一用 `<provider>·<id>` 标识 helper（如 `codex·helper-3f2a`），便于用户口头指代。

### 3.4 角色、可写性与合并审查

- 新增内置角色 `helper`（`prompts/roles/helper.md`）：通用只读助手，“只读，不修改文件；调查/审查/回答后 `report_result`”。
- **`agents` 持久化 `writable INTEGER NOT NULL` 快照**：在 `tool-router.ts`、`delivery.ts`、`lifecycle.ts`、`review.ts`、`turns.ts` 共 7 处把对 `READONLY_ROLES` 的直接判断改为读 `agent.writable`（保留 `READONLY_ROLES` 兼容导出并加入 `helper`），为 C2 自定义角色文件铺路。
- **角色与可写性规则**（一期仅开放内置角色，**写入型角色永远不在 lead 工作区运行**）：
  - `role` 决定可写性：`helper` / `planner` / `reviewer` 为只读，`coder` / `tester` 为可写。
  - 未传 `role` 时，`write` 作为简写：`write: true` → `coder`（可写），未传或 `write: false` → `helper`（只读）。
  - 同时传 `role` 与 `write` 且冲突时拒绝，并给出正确写法提示。
- **helper 权限默认值**：
  - 未显式传 `permissionMode` 时，只读与可写 helper 均沿用 CloudCLI Agent API 的默认 `bypassPermissions`（与现有 `spawn_agent` 的 `planner`/`reviewer` 一致；Claude 和 Antigravity 的 `plan` 模式会拦截 `mcp__coagent__report_result` 等 MCP 工具导致后台 helper 卡在审批弹窗），调用方仍可按需显式传入 `permissionMode`。可写 helper 首次出现在某个 `adhoc` run 时 tab 显示一次提示，不阻塞。
- **可写 helper 的合并与审查**：
  - 复用抽离出的 `SpawnService` 完成 worktree 创建、operation 记录与原子落库。
  - `adhoc` run 默认 `auto_review: false`，且 **`request_merge` 不强制前置 `request_review`**。
  - 合并关卡展示完整 diff、醒目标注**「未经 agent 审查」**，并检查 lead 工作区是否有未提交改动（`git.merge` 已有 tracked 脏状态阻断，关卡打开时同步给出提醒）。
  - 合并关卡对未经审查的 `adhoc` writer 提供两个操作按钮：
    1. **直接合并**：照常执行快照校验 + 合并；
    2. **先让 `<另一 provider>` 审查**：触发标准 `request_review` 流程，并使当前未审合并关卡关闭/待审后再重新发起。
  - `planned` run 维持强制 `request_review` 规则不变。

### 3.5 结果通知与打扰控制

- **策略快照（不依赖可变的 `run.kind`）**：
  - `agents` 新增 `result_delivery_policy TEXT NOT NULL DEFAULT 'batch'`（取值 `each | batch | none`）；
  - `messages` 新增 `delivery_policy TEXT`（写入 `result` 消息时从来源 agent 快照）。
  - `adhoc` run 的 helper 默认 `'each'`，传 `notify: 'none'` 时为 `'none'`；`planned` run 统一 `'batch'`（`planned` 下 `notify: 'each'` 延后到后续版本）。
- **`DeliveryService.deliver()` 分流**：
  - `delivery_policy = 'none'` 的结果消息**不触发主动推轮**，只留在 tab 与 inbox 中，等用户主动问“看看 codex 的结果”时由 lead 调 `read_inbox` / `get_result` 读取。
  - `delivery_policy = 'each'` 的结果消息在 lead 空闲时单独投递；若同一队列里同时混有 `batch` 结果（例如升级期间），**仅 claim urgent 消息与 `each` 子集**，`batch` 结果留在队列中不串流。
  - 同一时刻到达的多个 `each` 结果仍合并为一轮，正文格式为紧凑短卡片：`[coagent] <provider>·<id> 完成（只读/可写）：<summary>；全文用 get_result`。
- **防打扰与极简 adhoc 提示词**：
  - 首次通过 `delegate` 提升为 `adhoc` lead 时，注入极简 `prompts/adhoc-lead.md`（而非整份 `prompts/lead.md`），明确规定：**收到 adhoc 结果时仅向用户简要转述结论，不得擅自改代码或继续派活**，除非用户原话已明确要求后续动作。
  - tab 卡片标明每条结果「已送达主会话 / 未送达（静默）」。

### 3.6 `wait: true` 与幂等委派请求

- **为什么不能“调用一次 `delegate` 再 `decideInline`”**：现有预算超限只开 gate、不建 worker，批准只增加一次 override 额度并要求客户端重试（`merge.ts:88-94`），且 Codex/Antigravity 无 inline elicitation（`mcp-shim.ts:455-457`）。
- **设计**：
  - 新增表 `delegation_requests(request_id PRIMARY KEY, run_id, lead_agent_id, args_json, status, gate_id, agent_id, error, created_at, updated_at)`，状态机：`created → budget_pending → spawning → spawned | rejected | failed`。
  - shim 每次收到 `delegate` 调用时生成一个稳定 `request_id` 传给 broker（模型不可见），解决预算审批续跑与网络响应丢失重试的幂等性。
  - **正常路径**：broker 原子校验、创建 worker，记录 `status = 'spawned', agent_id` 返回；若 `wait: true`，shim 拿到 `id` 后转调 `pollUntilDone('wait_for_agents', { agents: [id] })`。
  - **触发预算关卡**：broker 持久化 `delegation_requests(status = 'budget_pending')` 并将预算 gate 绑定该 `request_id`。用户批准预算 gate 时，broker 消费审批并 **exactly-once 派生 worker**（同一 `request_id` 绝不重复创建）；拒绝时置 `rejected`。
    - Claude（支持 inline approval）：shim 走 `decideInline`，审批通过后向 broker 查询该 `request_id` 拿 `agent_id`，若 `wait: true` 则无缝衔接 `wait_for_agents`。
    - 非 inline 客户端（Codex/Antigravity）：`delegate` 直接返回待审批 gate 信息与提示；用户在 tab 批准后 broker 自动派生 worker，结果按既定 `notify` 策略送达。
  - **超时、暂停与取消**：
    - `wait_for_agents` 30 分钟超时（`give_up: true`）或因额度暂停提前返回时，文本必须包含 `id`、`tabUrl` 和“仍在后台运行”的提示。
    - 用户取消 MCP 调用时，明确**取消等待 ≠ 取消 worker**；派生成功后 shim 立刻发一条带 `id` 的 progress 通知，并在 tab 中可追踪。

### 3.7 `adhoc` 生命周期、追问、放弃与原地升级

- **空闲自动结束（持久化计时）**：
  - 默认 `adhocIdleMinutes = 120`（设置页可改）。
  - `runs.adhoc_idle_since` 持久化在 SQLite 中，重启不丢。仅当以下条件**全部满足**时视为可回收，首次满足写入时间戳，任一条件打破立即清空：
    1. `kind = 'adhoc'` 且 `upgrade_status = 'none'`；
    2. 无活跃/持槽/在途 worker（复用 `holdsSlot` 与 `workerInFlight`，并显式排除 `error`、`interrupted`、`paused`、`starting`、`running`、`idle`）；
    3. 不存在任何未处置的 worktree（含未合并、未显式放弃的 writer）；
    4. 无 `queued` 或 `dispatching` 消息（包括 lead 正在接收的结果）；
    5. 无 pending 的 gate 或 active review；
    6. lead 不在 `waiting` 或持有活跃 lease。
  - 持续满 `adhocIdleMinutes` 后，先 `markEnding` 再走现有 `endRun(runId, removeWorktrees = false)` 仓库锁与 stop barrier，事件中记录 `reason: 'adhoc_idle'`。
  - `identify()` 过滤 `ending_at IS NOT NULL`，避免刚进入 ending 的 run 粘住新一次 `delegate`。
- **追问同一个 helper**：
  - `adhoc` run 处于 active 期间，只读 helper 汇报后自动结束但保留会话，lead 调 `send_message(helper-id)` 自动原子重开（现有 `delivery.ts:30-49`）。
  - 若 run 已在 120 分钟后自动结束，不再无条件复活已结束/已归档 run（避免破坏报告冻结）；报错提示明确告知用户“该委派会话已结束，可重新 `delegate`”。
- **废弃 writer 的提醒与显式放弃**：
  - 可写 helper 汇报后仍因未合并 worktree 持槽（占 `MAX_WORKERS=4`）且阻止 run 自动结束。
  - 汇报后超过一定时间未合并/未建门时，在 tab 卡片显示“待合并或放弃”提示；提供显式放弃操作（复用 `end_agent`，释放槽位并标记 worktree 已放弃，**绝不自动删除 worktree**；归档或手动清理时再由用户决定是否删除）。
- **取消边界（一期明确口径）**：
  - `end_agent` / `endRun` 只停止接收结果、取消排队消息并释放槽位，**不中止 CloudCLI 中正在运行的轮次**（需二期 C3 `sessions/:id/abort`）。tab 文案明确写为“停止接收结果；当前轮次会自然跑完”。
- **原地升级（`adhoc` → `planned`）**：
  - `adhoc` lead 调用 `submit_plan`（不带 `continue_from`）时，**不立刻修改 `kind`**，而是在同一事务内：
    - 设 `upgrade_status = 'pending'`、`plan_status = 'pending'`，打开计划关卡；
    - 计划关卡正文展示“已用 token / 新预算”及现有未合并 writer 的合并策略影响（是否自动附带已有委派结果摘要由 lead 自主写入计划，不强制拼接）；
    - 无条件清除旧的未消费 adhoc 预算 override 并令旧预算 gate 过期。
  - **审批通过**：原子提交 `kind = 'planned'`、`upgrade_status = 'none'`、`plan_status = 'approved'`。
  - **审批拒绝**：原子回退 `upgrade_status = 'none'`、`plan_status = 'none'`，保持 `kind = 'adhoc'`，用户可继续轻量 `delegate` 或再次 `submit_plan`。
  - 已在运行的 adhoc helper 不受影响，因 `result_delivery_policy = 'each'` 已快照，升级期间及之后仍按 `each` 投递，不与新 `planned` batch 混流。

### 3.8 预算、并发与权限

- **provider 并发上限**：照常生效（`providerCapError`）；Antigravity 默认 `defaultCap = 1`，报错时明确给出可用替代 provider。
- **worker 名额**：`adhoc` run 同样受 `MAX_WORKERS`（4）约束；只读 helper 汇报后自动结束不占槽。
- **预算**：`adhoc` run 默认取全局设置 `adhocBudgetTokens`（默认空 = 不限）；超限走 3.6 的绑定请求预算关卡。文档与 tab 明确标注：预算只统计 Codex / Antigravity 的轮次用量，Claude 上下文快照不计入。

### 3.9 Skill、Prompt 与注册

- **拆分 Skill**：
  - 保留 `skills/coagent/SKILL.md`（`disable-model-invocation: true`），专用于显式 `/coagent` 多阶段计划流程。
  - 新增 `skills/coagent-delegate/SKILL.md`（**不设** `disable-model-invocation`），由模型自动发现：
    - 触发规则：消息开头 `#claude` / `#codex` / `#agy` / `#antigravity`（后接空格或 `:`，支持 `#provider:model`）；明确要求另一 provider 执行的自然语言（“让/交给/请 codex 审一下”）；明确不触发对比问句（“codex 和 claude 哪个好”）和代码块内容；不确定时先确认再派。
    - 行为约束：追问用 `send_message`、取消用 `end_agent`、结果只简要转述、工具不可用时提示重启会话。
- **注册与 Antigravity 补齐**：
  - `src/shared/providers.ts` 为 `antigravity` 补充 `skillDir`（`.agents/skills/`），避免在未注册 Codex 时 Antigravity 读不到 skill。
  - `src/broker/registration.ts` 同时安装/卸载 `coagent` 与 `coagent-delegate` 两个 skill。
- **Prompt**：
  - 新增 `prompts/roles/helper.md`（只读通用助手）。
  - 新增 `prompts/adhoc-lead.md`（极简 adhoc 引导，替代整份 `lead.md`）。
  - 更新 `prompts/lead.md`（说明 planned run 下可调用只读 `delegate` 及原地升级）。

### 3.10 前端：会话树（A + B）与 Tab

#### A. CloudCLI 左侧边栏会话树增强（CloudCLI fork 通用补丁）
- 现有 `parentSessionId` 机制（`turns.ts:166-172` + fork patch 4–6）已自动将 `delegate` 派出的 helper 挂载在主会话下。
- 本期在 `SidebarProjectSessions.tsx` / `SidebarChildSessionItem.tsx` 增强：
  1. **子树折叠与计数**：父会话下存在子会话时展示折叠开关与数量角标；存在运行中子会话时默认展开并保持父节点活跃提示，空闲子会话较多时可一键收起。
  2. **子会话状态与操作**：子会话行清晰区分运行中 / 后台运行 / 已完成状态，支持快捷归档或清理已结束子会话（不误删运行中会话）。

#### B. CoAgent Tab 会话树视图与委派卡片（纯插件）
- **会话树视图**：以当前主会话（Lead）为根展示树状层级——`主会话 → 各次委派 helper / worker → 关联审查 reviewer`（底层读取 `reply_to_agent_id` / `review.subjectWorker`，天然兼容未来 A3 多层子委派）：
  - 支持展开/折叠分支；节点展示 `<provider>·<id>`、角色、只读/可写角标、实时状态、已送达/未送达标记、token 用量与摘要；
  - 点击节点在详情抽屉查看完整输出与 diff；节点内直接提供「打开会话」「停止接收结果 / 放弃」「触发合并关卡」等快捷操作。
  - 与现有泳道时间线共存（`adhoc` run 默认优先呈现会话树 + 委派卡片，无计划区与计划关卡节点，可切换时间线）。
- **合并与提醒**：
  - 可写 helper 首次出现时显示一条非阻塞提示；长期未合并的 writer 显示“待合并或放弃”提示；
  - 未审合并关卡醒目标注「未经 agent 审查」、展示 lead 脏工作区提示，并提供「直接合并」与「先让 `<另一 provider>` 审查」双按钮。
- **已结束与归档**：已结束的 `adhoc` run 进入已结束列表，按“委派”分组折叠，支持批量归档（不自动删除）。
- **设置页新增**：`adhocIdleMinutes`（默认 120）、`adhocBudgetTokens`（默认空）、`delegateDefaultProvider`（默认自动选择另一可用 provider）。
- **报告（`report.ts`）**：记录 run `kind`、自动结束原因（`adhoc_idle`）以及未处置 worktree 列表。

### 3.11 输入框 `#` 补全（CloudCLI 插件扩展点）

参照现有 `toolRenderers` 插件扩展模式（`manifest.json` 声明 + Blob URL 加载单实例 ES 模块），在 CloudCLI fork 中新增通用、可上游化的 **Composer 输入补全扩展点**，由 CoAgent 插件消费：

- **CloudCLI 宿主扩展点（fork 补丁，通用不耦合 CoAgent）**：
  - `manifest.json` 支持可选字段 `inputCompletions: [{ trigger: '#', position: 'line-start' }]`。
  - 插件入口模块（`dist/index.js`）可选导出 `getInputCompletions(context, host)`：
    - `context`: `{ trigger, query, textBeforeCursor, project, sessionId, provider }`
    - `host`: `{ rpc(method, path, body?), listProviders(): Promise<PluginProviderInfo[]> }`（其中 `listProviders()` 直接复用宿主各 provider 可用性与 coagent.16 动态模型列表缓存）。
    - 返回 `PluginCompletionItem[]`：`{ id, label, insertText, description?, detail?, group?, providerIcon?, keepOpen?: boolean }`。
  - `ChatComposer` 命中已启用插件的触发符与位置规则时，异步查询并复用现有 `CommandMenu` 风格浮层与键盘导航（↑/↓、Tab/Enter 插入、Esc 关闭）；vanilla CloudCLI 或无插件时零影响优雅降级。
- **CoAgent 插件补全实现（`src/frontend/completions.ts` + `manifest.json`）**：
  - 仅在行首 `#` 触发，不干扰正文中的 `#123` 或 Markdown 标题。
  - **一级补全（`#` + 过滤词，无 `:`）**：补全可用 agent（`#claude`、`#codex`、`#agy`），显示图标、简介及当前可用/并发状态；选中插入 `#<provider> `，输入 `:` 自动转入二级补全。
  - **二级补全（`#<provider>:` + 模型过滤词）**：读取 `host.listProviders()` 中该 provider 的动态模型列表，按关键字实时过滤，选中插入 `#<provider>:<model> `。

### 3.12 协议、Schema 与演进预留

- **协议兼容**：**保持 `PROTOCOL_VERSION = 1`**。新增 `delegate` MCP 工具与可选响应字段均向后兼容，避免触发 `mcp-shim.ts:48-52` 与 `server.ts:109-113` 的严格版本拒绝导致运行中的旧会话全部失效。旧会话照常使用既有工具，重启后自动看到 `delegate`；在 skill 和文档中注明“看不到 `delegate` 时重启会话”。
- **Schema 迁移（自动备份）**：
  - `runs`：`kind`、`upgrade_status`、`adhoc_idle_since`；
  - `agents`：`writable`、`result_delivery_policy`、`reply_to_agent_id`（预留 A3）；
  - `messages`：`delivery_policy`；
  - 新表 `delegation_requests`（含 `request_id` 幂等键）。
  - 同步更新 `Store.diagnostics()` 列清单与 `Store.stateVersion()`（纳入 `kind`、`upgrade_status`、`delegation_requests` 状态）。

## 4. 第二期：引用任意会话与轮次中止（依赖 fork）

只列边界，第一期不实现。

- fork 补丁（C3）：
  - `GET /api/agent/sessions/:id/messages`（API key 鉴权，`limit/offset`，默认只返回用户/助手可见消息；可选 `includeToolSummary=1` 返回编辑/命令摘要，在 `fetchHistory` 结果上过滤，不透传）。
  - `POST /api/agent/sessions/:id/abort`（配套“安静中止”，不触发向 lead 投递冗余系统消息，支持立即中止运行中 helper）。
- MCP 工具：`read_session(session, view)`、`send_to_session(session, message, mode:'queue')`（一期不为 `delegate` 暴露隐式 `session` 字符串参数，避免语义冲突）。
- 授权：仅非 worker 会话可调用；不能指向自身或 active run 内 agent；broker 通过 `messages` 接口核验目标会话 id/链接出现在调用方最近一条用户消息中，否则经 tab/inline 表单请求用户确认。
- 外部会话信箱：存 SQLite（含租约），409 忙时排队，单收件会话 ≤ 50 条、≤ 256 KiB，6 小时未送达标记 undeliverable。

## 5. 改动清单（第一期）

| 位置 | 改动 |
|---|---|
| `src/shared/protocol.ts` | 新增 `delegate` ToolName、`RunKind`、`UpgradeStatus`、`ResultDeliveryPolicy`、`DelegationRequestDTO`、`RunDTO`/`AgentDTO`/`GateDTO`/`StateDTO` 新字段 |
| `src/shared/providers.ts` | 为 `antigravity` 补充 `skillDir`（`.agents/skills/`） |
| `src/broker/store.ts` | schema 迁移（`runs.kind`/`upgrade_status`/`adhoc_idle_since`、`agents.writable`/`result_delivery_policy`/`reply_to_agent_id`、`messages.delivery_policy`、`delegation_requests`）；并发 promote 唯一性保护；`diagnostics()`、`stateVersion()`、`toRun`/`toAgent` 同步 |
| `src/broker/spawn.ts`（或抽离模块） | 抽离共享 `SpawnService`（worktree 规划/创建/补偿、cap/slot/runOpen 二次校验、原子落库）；统一角色与默认 provider 解析器 |
| `src/broker/tool-router.ts` | `delegate` 分支（含 `request_id` 幂等与预算挂起）；`adhoc` 提升与极简 prompt；`spawn_agent` 在 `adhoc` 拒绝；`planned` 下 `delegate` 限只读；`submit_plan` 原地升级（`upgrade_pending`）；`request_merge` 在 `adhoc` 放开无前置 review；`identify()` 过滤 `ending_at`；7 处 `READONLY_ROLES` 迁移至 `agent.writable` |
| `src/broker/merge.ts` | `upgrade_pending` 批准提交 `planned` / 拒绝回 `adhoc`；预算 gate 批准触发绑定 `delegation_requests` 的 exactly-once spawn；adhoc 未审合并关卡支持“先让另一 provider 审查”动作；lead 脏工作区提示 |
| `src/broker/delivery.ts` | 按 `messages.delivery_policy` 分流（`none` 不推、`each` 仅 claim urgent+each 子集不与 `batch` 串流）；只读重开改读 `agent.writable` |
| `src/broker/lifecycle.ts` | 持久化 `adhoc_idle_since` 与安全 GC（含完整排除条件）；废弃 writer 提醒与显式放弃释放槽位；`handoff` 改读 `agent.writable` |
| `src/broker/review.ts`、`src/broker/turns.ts` | 自动结束逻辑改读 `agent.writable`；合并关卡触发审查衔接 |
| `src/broker/broker.ts`、`src/broker/state.ts`、`src/broker/server.ts` | 设置项 `adhocIdleMinutes` / `adhocBudgetTokens` / `delegateDefaultProvider` 的读取、校验与 `/config` API；`/state` 与 `sessionRuns` 暴露 `kind`/`upgradeStatus`/委派投递状态；合并关卡“转审查”路由；生命周期 tick 接线 |
| `src/broker/report.ts` | 报告补充 `kind`、无计划 adhoc 展示、自动结束原因、未处置 worktree 列表 |
| `src/broker/constants.ts`、`src/broker/registration.ts` | `READONLY_ROLES` 加 `helper`（保持兼容导出）；注册/卸载 `coagent` 与 `coagent-delegate` 双 skill |
| `src/shim/mcp-shim.ts` | 新增 `delegate` 工具定义；自动生成 `request_id`；`wait: true` 兼容预算 inline/非 inline 审批、progress 带 id、超时/取消文案；保持 `PROTOCOL_VERSION = 1` |
| `src/frontend/`、`manifest.json` | `index.ts`、`runPhase.ts`、`timeline.ts`、`toolCards.ts`、`notifications.ts`、新增 `sessionTree.ts` 与 `completions.ts`：Tab 会话树视图（B）、adhoc 委派卡片、未审合并关卡双按钮、放弃/提醒、已结束按委派折叠与批量归档、设置项；导出 `getInputCompletions`（`#provider` 与 `#provider:model`）并在 `manifest.json` 声明 `inputCompletions` |
| `prompts/`、`skills/` | 新增 `prompts/roles/helper.md`、`prompts/adhoc-lead.md`、`skills/coagent-delegate/SKILL.md`；更新 `prompts/lead.md` |

#### CloudCLI Fork 配套补丁（`cloudcli-fork`，完成后导出至 `patches/`）

| 位置 | 改动 |
|---|---|
| `src/modules/plugins/`、`src/modules/chat/composer/`、`src/shared/types.ts` | 新增通用 `inputCompletions` 插件扩展点：解析 manifest `inputCompletions`、复用插件模块加载器调用 `getInputCompletions(context, host)`、向插件暴露 `host.listProviders()`（含 coagent.16 动态模型列表），并在 `ChatComposer` 中复用 `CommandMenu` 风格渲染 `#` 补全浮层与键盘选择 |
| `src/modules/sidebar/SidebarProjectSessions.tsx`、`SidebarChildSessionItem.tsx` | 侧边栏子会话树（A）：父节点支持折叠/展开子会话与数量角标、运行中子会话高亮保持展开、子会话状态清晰区分与快捷归档/清理 |

## 6. 验证

- **单元/集成与迁移测试**（`test/broker.test.ts`、`test/migrations.test.ts`、`test/shim-retry.test.ts`、`test/toolCards.test.ts`、`test/timeline.test.ts`、`test/runPhase.test.ts`）：
  - 无 run 会话 `delegate` → 创建 `adhoc` run，无计划关卡，只读 helper 共享 cwd；并发两次首次 `delegate` 仅建一个 run。
  - 角色与 `write` 校验全覆盖；`agents.writable` 快照替代 `READONLY_ROLES`；未传 `permissionMode` 时保持默认（`null`），显式传入时按 provider 校验生效。
  - 默认 provider 解析优先级（显式 > 设置 > 异构可用 > 自身）；目标暂停或满 cap（如 agy=1）时快速报错并列替代项。
  - 状态权限矩阵：`planned` 未批准拒绝 `delegate`、已批准仅允许只读 `delegate`；`upgrade_pending` 拒绝 `delegate`；worker 拒绝 `delegate`；`adhoc` 拒绝 `spawn_agent`。
  - 投递分流：`each` 逐个投递、`none` 静默留 inbox；`each` 与 `batch` 同队列互不串流。
  - 幂等与 `wait: true`：同 `request_id` 重试不重复派活；预算审批后 exactly-once spawn（覆盖 inline 与非 inline 客户端、响应丢失）；30 分钟超时与取消 wait 返回 `id`/`tabUrl` 且 worker 继续跑。
  - 空闲自动结束：持久化 `adhoc_idle_since`（跨重启保持）；存在 `error`/`interrupted`/`dispatching`/pending gate/review/未处置 worktree 时不回收；到期结束记录原因；120 分钟后追问给出清晰提示；刚 `markEnding` 后再 `delegate` 创建新 run；废弃 writer 显式放弃释放槽位且保留 worktree。
  - 原地升级：`upgrade_pending` 拒绝回退 `adhoc`；批准原子切 `planned` 并清旧预算 override；升级前已在跑的 helper 仍按 `each` 投递。
  - adhoc 可写合并：允许无前置 review 开合并关卡并标注未审；走“直接合并”与“先让另一 provider 审查”两条路径；lead 脏工作区正确拦截。
  - 协议与迁移：`PROTOCOL_VERSION = 1` 旧 shim 兼容；schema 迁移前自动备份、列检查与 `stateVersion()` 变化。
  - 前端会话树与补全：Tab 会话树（B）构建、展开/折叠与节点动作单测；`getInputCompletions` 对 `#` / `#codex` / `#codex:` / 非行首 `#123` 的补全过滤单测；CloudCLI fork 侧验证侧边栏子会话树（A）折叠/角标与 `ChatComposer` 插件补全浮层键盘交互及无插件降级。
- **真实 E2E（真实 CloudCLI）**：
  - Claude 会话自然语言/`#codex` 触发 `delegate` 审查 → 简短结果投递；
  - `delegate(write: true)` 给 agy → 合并关卡分别验证「直接合并」与「先审查再合并」；
  - `adhoc` 原地升级为 `planned`（拒绝回退 + 批准正式化）。

## 7. 决策记录（已定稿）

| # | 议题 | 结论 |
|---|---|---|
| 1 | 只读 helper 结束后，adhoc 卡片在 tab 中保留多久？ | 随 run 自动结束后进入已结束列表，按“委派”分组折叠，支持批量归档，不自动删除。 |
| 2 | `adhocIdleMinutes` 默认值？ | **120 分钟**（避免聊一会儿回来追问同一 helper 时 run 已结束），持久化 `adhoc_idle_since`。 |
| 3 | 是否允许 `planned` run 的 lead 用 `delegate` 派可写 helper？ | **一期仅允许只读**；可写任务统一走 `spawn_agent`。 |
| 4 | `#agy` 等前缀是否支持模型名（如 `#codex:gpt-5.5`）？ | **支持 `#provider:model`**（透传给 CloudCLI 校验，不做模糊匹配），暂不扩展 `:effort`。 |
| 5 | `adhoc` 可写 helper 是否强制前置 `request_review`？ | **不强制**；合并关卡标注“未经 agent 审查”并展示完整 diff，由用户在「直接合并」和「先让另一 provider 审查」间二选一。 |
| 6 | 只读 helper 默认权限模式？ | 默认沿用 CloudCLI Agent API 的 `bypassPermissions`（与 `spawn_agent` 一致，避免 `plan` 模式拦截 `report_result` 等 MCP 工具）；仍支持显式传 `permissionMode`。 |
| 7 | 协议版本号是否升为 2？ | **保持 `PROTOCOL_VERSION = 1`**（向后兼容扩展，不打断已打开会话）。 |
| 8 | 一期取消是否中止运行中轮次？ | **一期不强杀**，UI/文案如实说明“停止接收结果，当前轮次自然跑完”；C3 `abort` 放二期。 |
| 9 | 前端会话树形态？ | **A + B 都要**：CloudCLI 侧边栏子会话树支持折叠/计数与状态增强（fork 补丁），同时 CoAgent Tab 提供以主会话为根的会话树视图（纯插件）。 |
| 10 | `#` 之后的命令提示怎么做？ | **补全 agent 及模型，做成 CloudCLI 插件扩展点**：fork 提供通用 `inputCompletions` + `host.listProviders()`，CoAgent 插件实现行首 `#provider` 与 `#provider:model` 二级补全。 |
