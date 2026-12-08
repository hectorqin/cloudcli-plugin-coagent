# 借鉴 CodexHost 的方案（第二稿）

> 状态：第二稿（2026-12-08）。第一稿经 agy 只读评审，本稿改正其核实出的事实错误，并按用户意见把“灵活委派”和“讨论模式”列为两个主方向。
> 对照基线：CodexHost `b55d40d`（v0.38.0）；CoAgent v0.6.0（`main`）；CloudCLI 1.37.9（已安装）/ fork `coagent/v1.37.11-coagent.14`。
> 不变的部分：计划/合并/预算关卡、worktree 合并、额度暂停续跑、provider 并发上限。灵活委派与讨论模式是在它们之外新增的轻量入口，不削弱现有流程。

## 1. CodexHost 可借鉴的能力（v0.27–v0.38）

| 能力 | 要点 | 文档 |
|---|---|---|
| 灵活委派 | 任意会话一句话（`#agent`）派任务给任意 Harness；子任务是独立原生会话；发起方可 `wait`、`read`、`watch`（停下时一次性通知）或不管；可引用任意会话“读它、问它、指挥它”；信箱模式给忙碌会话排队发消息 | `docs/product/multi-agent-delegation.md`、`thread-watch.md`（含 `## 信箱（thread send --mailbox）`） |
| 群聊 | 成员 = 独立会话的绑定；默认对等，可选 Leader；`@` 路由，未被 `@` 不唤醒；按成员游标投递未读（16 KiB / 单条 4 KiB）；roster 仅变化时注入；共享记忆（版本 + 乐观锁，压缩后重注并重注群规）；`maxAgentHops` 跳数 + 总量熔断，人类发言解除；`[[NO_REPLY]]` 两种用法（只回它＝不发言；正文独立一行＝发言但不触发下游接力） | `multi-harness-group-chat.md` |
| 跨 Harness 交接 | 不调用 LLM 的规则打包，硬上限 16,000 UTF-8 字节；第 1 轮锚点 + 倒序完整轮次（用户留头、助手留尾）+ 中间索引；命令摘要状态 `ok/failed/cancelled` | `cross-harness-handoff.md` |
| 自定义角色 | `.md` + frontmatter（harness/model/thinking/指令）；单文件损坏跳过不连累其他；会话创建时保存不可变 `roleSnapshot` | `custom-agent-roles.md` |

CodexHost 没有的：计划/合并/预算关卡、合并与清理、额度暂停续跑、模板。它重启后会终止运行中的 Turn（不续跑），但持久化的 watch 与信箱会恢复投递。

## 2. CoAgent 现状（经 agy 核实修正）

- **入口**：会话第一次调用 `submit_plan` 或 `spawn_agent` 时被提升为 lead（`src/broker/tool-router.ts:87-91`）；`spawn_agent` 要求计划已批准（`tool-router.ts:210-211`）。worker 不能再派 worker。
- **消息**：`send_message(to)` 只在同一 run 内点对点（定义 `src/shim/mcp-shim.ts:343`，实现 `tool-router.ts:289-299`）。broker **不转发 agent 的自然语言回复**，worker 向 lead 发信全靠 `report_result`/`report_review`/`send_message`；`cloudcli.send()` 也不收集最终回复文本（`src/broker/cloudcli.ts:39-50`），但事件流里有 `kind:'text', role:'assistant'` 事件（`helpers.ts:68` 已在读取）。
- **投递**：`messages` 按 `to_agent` 独立投递，`delivery_state`（queued/dispatching/delivered/cancelled）+ 租约 + attempts（`store.ts:140-154`），gate 消息会被乱序消费。`formatInbox()`（`helpers.ts:169`）被 `deliver()`、`wait_for_agents`（`delivery.ts:207`）、`read_inbox`（`tool-router.ts:304`）共用，无总字节预算。已有截断：结果字段 750 字符（`helpers.ts:178`）、`report_result.summary` 1000 字符、`reworkMessage` 12,000 字符、`reviewTask` 4,000/8,000 字符。
- **共享上下文**：plan 与 Previous phase 块只给 lead 和计划关卡，**不注入 worker**（worker 首轮只有 `prompts/worker.md` + task）。
- **角色**：`prompts/roles/*.md` 为内置 prompt；设置页 `roleProviders`（`broker.ts:228-236`）可给角色名绑定默认 provider；`READONLY_ROLES = {planner, reviewer}` 写死（`constants.ts:4`，7 处引用），**自定义角色一律被当作 writer 建 worktree**。
- **权限**：2026-11-25 决议插件不做权限策略，worker 默认 `bypassPermissions`（`ROADMAP.md:260`）；`spawn_agent`/`handoff_agent` 已支持单 worker `permissionMode`。
- **停止**：`endRun()`/`stopRun()`（`lifecycle.ts:462/570`）只改 DB 状态、取消排队消息、令关卡过期，**不中止 CloudCLI 中正在跑的轮次**；`HttpCloudCli` 没有 abort 接口。单 worker 结束用 `endAgent()`。
- **预算**：软预算只在 `spawn_agent`/`handoff_agent` 时检查（`broker.ts:319-339`），不拦截消息投递。
- **会话历史**：CloudCLI 有 `GET /api/providers/sessions/:id/messages`（`provider.routes.js:852`，`sessionsService.fetchHistory`），但挂在用户 JWT 鉴权下（`index.js:164`），broker 的 API key 访问不到；`/api/agent/sessions/:id`（API key）只返回状态。

## 3. 方向 A：灵活委派

目标：不写计划、不等审批，在任意 CloudCLI 会话里一句话把事交给另一个 provider，随后可等、可读、可不管；需要时再升级为完整 run。

### A1. 即时委派 `delegate`（P0）
- 新 MCP 工具：`delegate(task, provider?, role?, model?, effort?, worktree?: boolean, wait?: boolean)`。
- 调用方不在 run 中时，自动创建 **ad-hoc run**：`runs.kind = 'adhoc'`，`plan_status = 'skipped'`，不开计划关卡；调用方成为该 run 的 lead。
- 默认只读：不建 worktree，与 lead 共享 cwd（同现有 planner/reviewer）。`worktree: true` 时按 writer 处理，**合并仍走合并关卡**，预算关卡、provider 并发上限、额度暂停续跑照常生效。
- `wait: true` 复用 `wait_for_agents` 阻塞语义；默认 `false`：立即返回 worker id 和打开链接，结果按现有规则在 lead 空闲时投递（等价于 CodexHost 的 watch）。
- Skill：`/coagent` 之外新增触发语义——用户说“让 codex 看看”“交给 agy 查一下”时调用 `delegate`；`#claude`/`#codex`/`#agy` 前缀作为显式写法写入 skill（解析在模型侧，broker 不扫描用户文本，避免误触发，与 CodexHost 一致）。
- 升级：ad-hoc run 可用 `submit_plan(continue_from: <adhoc run>, carry_over: [...])` 转成完整 run（复用现有分阶段机制）。
- 改动点：`tool-router.ts` 的提升逻辑（87-91）与计划检查（210）按 `kind` 分支；`store` 增 `runs.kind`（schema 迁移）；tab 中 ad-hoc run 用轻量卡片展示，无计划区。
- 风险：bypass 权限下一句话即可起一个 worker——默认只读、仍受 `MAX_WORKERS`、provider 上限与预算约束；首个 writer 委派在 tab 提示一次。

### A2. 引用任意会话：读它、问它（P1，需 fork 小补丁）
- fork 补丁：新增 `GET /api/agent/sessions/:id/messages`（`validateExternalApiKey`，薄包装 `sessionsService.fetchHistory`，带 `limit/offset`，只返回用户/助手可见消息，不含工具输出与思考）。
- MCP 工具：
  - `read_session(session, view: 'result'|'messages', from?, to?)`：默认只返回最后一条助手回复（避免把对方过程灌进上下文，同 CodexHost `thread read` 默认视图）。
  - `send_to_session(session, message, mode: 'queue'|'interrupt')`：经现有 `/api/agent` 续写会话；`queue` 在对方忙（409）时进入信箱，空闲后合并成一轮投递；`interrupt` 需要 abort 接口（见 C3），首期不做。
- 授权：只接受用户在本轮消息里显式给出的会话 id / 链接（CodexHost 的“用户给出即授权”），不提供列举其他会话的工具。
- 信箱上限沿用 CodexHost：单收件会话 ≤ 50 条、≤ 256 KiB，超过 6 小时未送达标记 undeliverable。
- 注入的外部会话内容一律用 `untrustedBlock`（`helpers.ts:143`）包裹。

### A3. worker 再委派（P2，先观察 A1 使用情况）
- 允许 worker 调 `delegate` 生成子 worker（`parent_agent_id`），结果回到发起的 worker 而非 lead；计入同一 run 的上限与预算；深度上限 2。
- 不确定收益，先不做，只预留 `parent_agent_id` 字段。

## 4. 方向 B：讨论模式

目标：多个 agent 就一个问题平等讨论（方案评审、对抗性审查、技术选型），用户可随时插话、点名、叫停；结论沉淀为共享记忆或转成计划。不写代码、不进入合并流程。

### B1. 形态
- `start_discussion(topic, members: [{name, provider, role?, model?, effort?}], leader?: 'lead'|name, max_hops?: number)`，或在 tab 中创建。创建者为 lead；所有成员只读、共享 lead 的 cwd，不建 worktree。
- 新表 `room_messages(run_id, seq, sender, sender_type: user|agent|system, body, mentions, hop, created_at)` 作为公共时间线；每个成员一条 `room_cursor(agent_id, last_seq, last_roster_version, last_memory_version)`。公共时间线与现有点对点 `messages`/`delivery_state` 完全分开，不改动 gate 消息的消费路径（回应 agy 对游标冲突的意见）。

### B2. 回复捕获（解决“broker 拿不到回复”）
- 讨论成员的轮次在 `runTurn` 的事件回调里累积 `kind:'text', role:'assistant'` 内容，轮次结束后取最后一段助手文本作为该成员的发言写入 `room_messages`。只对讨论 run 生效，普通 run 行为不变。
- `[[NO_REPLY]]`：整条回复仅为该标记 → 不写发言，游标前进；正文中独立一行 → 写发言但不解析 `@`、不触发接力。

### B3. 路由
- 解析发言中的 `@名字` / `@all`（先屏蔽代码块与行内代码，忽略自我提及）。用户消息默认唤醒：被 `@` 的成员；未 `@` 时按 `unmentioned`（默认 `leader`，可选 `none`/`last_speaker`/`all`）。
- 被唤醒成员收到一条打包消息：未读公共发言（总 16 KiB、单条 4 KiB，超出给 `read_room(from, to)` 回读提示）+ roster（仅成员增删时）+ activity（谁在说话）+ 共享记忆（版本变化时）。
- Leader 模式：非 leader 的自动接力只能唤醒 leader。

### B4. 防失控（必须与 B1 同时上线）
- `max_hops`（默认 6，0 表示不限，tab 显示警告）：同时限制单链深度和同一轮新增唤醒总数；触发后 `relay_paused`，tab 与 lead 收到通知；**用户任何新发言解除暂停并开启新一轮**。
- **预算在投递时检查**（回应 agy 的预算绕过意见）：讨论 run 每次唤醒成员前检查 `budget_tokens`，超 100% 时暂停接力并开预算关卡，批准一次放行一轮。
- 并发：讨论成员同一时间只跑一个轮次的 provider 上限照常生效；成员不占 `MAX_WORKERS` 写入名额，另设 `max_members`（默认 5）。
- 停止：tab 的“停止讨论”先置 `relay_paused` 并清空待唤醒；正在说话的成员轮次待其自然结束（abort 接口到位后再支持立即中止）。

### B5. 收尾
- `conclude_discussion(summary?)`：lead 或用户结束讨论；可把结论写入共享记忆（C1），或直接 `submit_plan(continue_from: <discussion run>)` 转成带关卡的实施 run。
- 讨论记录随 `archive_run` 进入 Markdown 报告。

### B6. 与“多个只读 reviewer + lead 汇总”的区别
后者是星型、一次性：每个 reviewer 只看任务，看不到彼此观点。讨论模式让成员看到并回应彼此发言（反驳、补充、收敛），并允许用户中途点名追问。适合需要交锋的场景；纯并行审查仍用现有方式。

## 5. 支撑项（两个方向共用）

| 编号 | 内容 | 优先级 | 说明 |
|---|---|---|---|
| C1 | run 级共享记忆 | P0 | 存 SQLite（`run_memory` 表，享受租约与 `VACUUM INTO` 备份）；首期仅 lead 与用户可写；注入覆盖 `deliver()`、`wait_for_agents`、`read_inbox` 与讨论唤醒；CloudCLI 接受轮次后才推进 `last_memory_version`；`carry_over` 时重置；Claude/agy 用 `context_tokens` 骤降判断压缩后重注，Codex 仅对 lead 每 6–8 轮兜底 |
| C2 | 用户可定义角色文件 | P0 | `.coagent/roles` > `<data-dir>/roles` > `prompts/roles`；frontmatter `writer/provider/model/effort`；**仓库级角色禁止设置 `permissionMode`**；spawn 时把 `writer` 与角色元数据快照到 `agents` 行，替换 `READONLY_ROLES` 硬编码；合并顺序：显式参数 > 角色文件 > 设置页 `roleProviders` > 内置默认；单文件损坏跳过并列出错误。delegate 与讨论成员都可直接引用角色 |
| C3 | fork：`sessions/:id/messages`、`sessions/:id/abort`、needsInput 状态 | P1 | A2 读会话、单 worker 中断、讨论立即停止、交接完整历史都依赖它；abort 需配套“安静中止”（不触发向 lead 的系统消息唤醒）与暂停中 worker 的冻结策略 |
| C4 | 投递打包器 | P1 | 沿用 `delivery_state`，用 `messages.id` 作为回读区间；总 16 KiB，普通单条 4 KiB，`reworkMessage`/gate/system 放宽到 12 KiB；保护 `Waited on:` 与 autoNote 不被截断；`get_result` 继续负责结果全文 |
| C5 | 交接加固（纯插件） | P1 | 在现有 `handoverTask()` 上加 16,000 字节预算与 `untrustedBlock`；C3 到位后再接入完整历史打包，失败时回退轻量版，不阻塞自动 handoff |
| C6 | Needs You 提示 | P2 | worker 使用非 bypass 权限卡在原生审批时，在 tab 与 `wait_for_agents` 中提示用户（依赖 C3 的 needsInput） |

不做：roster/activity 对普通 run 的 worker 每轮注入（worker 独立工作，属于噪音）；只在讨论模式和 lead 侧使用。

## 6. 落地顺序

1. **第一批（纯插件）**：C1 共享记忆、C2 角色文件、A1 即时委派。
2. **第二批**：B 讨论模式（B1–B5，依赖 C1 收尾、C2 选成员）、C4 投递打包器、C5 交接加固。
3. **第三批（fork）**：C3 补丁 → A2 读写任意会话、讨论立即停止、C6。
4. 观察后再定：A3 worker 再委派。

## 7. 验证

- A1：无 run 会话调用 `delegate` 创建 ad-hoc run 且无计划关卡；只读默认不建 worktree；`worktree:true` 合并仍需审批；预算与 provider 上限拦截；`submit_plan(continue_from)` 升级成功。
- B：@ 解析（代码块屏蔽、中文名、`@all`）；跳数与总量熔断、用户发言解除；投递时预算拦截；`[[NO_REPLY]]` 两种用法；回复捕获在 409 重排与中止时不重复写发言；真实三方讨论（Claude/Codex/agy）一次。
- C1/C2/C4/C5：见各项说明中的边界（版本冲突、轮次接受后推进、carry_over 重置、仓库级提权拒绝、单文件损坏跳过、多字节截断）。

## 8. 待决策

1. ad-hoc 委派的 writer（`worktree:true`）是否需要首次确认，还是只靠合并关卡把关？
2. 讨论模式默认 `unmentioned = leader` 还是 `none`（只记录不唤醒，更省 token）？
3. 讨论成员是否允许读文件以外的工具（如运行测试）？当前设计为只读成员，但 bypass 权限下“只读”靠约定，是否需要 `permissionMode: plan` 强制？
4. C3 的三个接口是一次性做进 fork，还是先只做 `messages`？
