# 接入更多 harness — 方案

> 状态：方案已定（2026-12-04），第 0 步（重构）进行中。
> 模板：Antigravity（agy）的接入过程，见 [ANTIGRAVITY.md](ANTIGRAVITY.md)。
> 范围：让 CoAgent 能把更多 coding agent CLI（下称 harness）当作 worker 使用。lead 仍是 Claude 或 Codex。

## 1. 现状：agy 是怎么接进来的

接入一个 harness 要动两层：

| 层 | agy 时做了什么 | 可复用程度 |
|---|---|---|
| CloudCLI fork | 通用 ACP 运行时（`acp-runtime.ts`、JSON-RPC 客户端，patch 0009） | 直接复用 |
| | agy 预设：二进制查找、版本检查、权限模式映射、model/effort 映射（`antigravity-preset.ts`） | 每个 harness 一份 |
| | `list/antigravity/` 下约 10 个文件：auth、models、sessions、mcp、skills、登录探测、额度 | 大多是 ACP 通用逻辑，被复制成了 agy 专属 |
| | `LLMProvider` 联合类型、provider 注册表、`parseProvider` 白名单、前端约 15 处列表、logo、i18n、token-usage | 散落各处，每加一个都要改一遍 |
| CoAgent | shim `callerFrom()`：从 `_meta` / 环境变量识别调用者 | 每个 harness 一段 |
| | `registration.ts`：把 shim 写进 harness 的全局 MCP 配置（带所有权标记） | JSON 格式可通用 |
| | 权限模式能力表、用量分类（turn / context）、额度错误分类 | 每个 harness 一份数据 |
| | 约 12 处写死 `'claude' \| 'codex' \| 'antigravity'`；ToS 警告、并发上限是 agy 专属写法 | 应收拢 |

## 2. 第 0 步：重构（先做）

目标：加一个 harness 时，CoAgent 只加一条描述，fork 只加一个预设文件、一个 logo 和几条 i18n。重构本身不改变任何行为，用现有测试和一次 agy 回归证明。

### 2.1 CoAgent：provider 描述表

新增 `src/shared/providers.ts`，每个 provider 一条描述（纯数据和纯函数，shim、broker、tab 三个 bundle 都能引用）：

```ts
interface ProviderSpec {
  id: Provider;                 // 'claude' | 'codex' | 'antigravity' | …，由 PROVIDER_IDS 推出
  label: string;                // UI 显示名
  identify?(env, meta, cwd): Caller | null;  // shim 识别调用者；数组顺序就是优先级
  permissionModes: readonly PermissionMode[];
  usage: 'context' | 'turn' | 'acp';  // token_budget 的解读方式；ACP 类 harness 统一用 'acp'
  defaultCap?: number;          // 默认并发上限；设了就用“先 wait_for_agents 再重试”的提示
  tosWarning?: string;          // 每个 run 第一次 spawn 时提示一次
  inlineApproval?: boolean;     // 是否支持 MCP elicitation 内联审批
  mcp: { kind: 'claude-cli' } | { kind: 'codex-toml'; file } | { kind: 'mcp-json'; file };
  skillDir?: string[];          // coagent skill 安装目录（相对 home），不设则不装 skill
}
```

识别顺序规则：读每次请求 `_meta` 的排前面，读环境变量的排最后（环境变量会从外层会话漏进 MCP 子进程，见 ANTIGRAVITY.md §4）。

由描述表生成或驱动的地方：

- `Provider` 类型、`SUPPORTED_PROVIDERS`、shim 里的 zod 枚举、模板校验、store 的键过滤、broker/tool-router 的校验和报错文本；
- `callerFrom()`、`PROVIDER_PERMISSION_MODES`、`extractUsage()`、默认并发上限和超限提示；
- `markAntigravityWarning` → 通用的 `markProviderWarning`，按 provider 各提示一次；
- `registration.ts`：按 `mcp.kind` 注册和注销，`upsertAntigravityJson` 改名为通用的 `upsertOwnedMcpJson`；
- tab：provider 开关、caps 文本、注册按钮文字、ToS 横幅。

额度错误分类（`quota.ts`）目前对所有 provider 通用，暂不进描述表；等某个 harness 有了专属格式再加 `quotaPatterns`。

### 2.2 CloudCLI fork：ACP provider 工厂

在新分支上把 `list/antigravity/` 抽象成 `createAcpProvider(preset)`：

- auth / models / sessions / mcp / skills / session-synchronizer 默认走 ACP 通用实现；
- 预设只写差异：`binary`（环境变量名、PATH、兜底路径）、`args`、`minimumVersion`、`mapPermissionMode`、`mapConfigOptions`，可选的 `probeAccount`、`readLimits`、`cleanupSession`、`mcpConfigPath`；
- 前端的 provider 列表、logo、显示名尽量收拢到 `src/shared/constants.ts` 一处。

fork 重构完成后出安装分支、导出补丁，用 agy 回归：设置页登录状态和额度、一次 agy 会话、一次 CoAgent agy worker。

## 3. 三类 harness 的接法

### 第 1 类：CloudCLI 已原生支持（cursor、opencode）

只改 CoAgent：

1. 实测 `/api/agent` 能否起这类会话、能否续接；
2. 弄清它们调 MCP 时怎么带会话 id（`_meta` 还是环境变量），写 `identify`；
3. 确定 MCP 配置位置和格式（如 `~/.cursor/mcp.json`），写 `mcp`；
4. 填权限模式、用量解读方式。

### 第 2 类：支持 ACP、CloudCLI 没有（Gemini CLI、Qwen Code、Copilot CLI、Goose、Kimi 等）

完全按 agy 的流程：spike → `docs/<NAME>.md` → fork 加预设 → CoAgent 加描述 → e2e（Claude lead → 新 worker → Codex reviewer → merge）。

spike 检查清单（对应 ANTIGRAVITY.md §3）：

- `initialize`：是否声明 `resume` / `load` / `close`、`mcpCapabilities`、authMethods；
- `session/new` 的 stdio `mcpServers` 是否生效；MCP 调用的 `_meta` 是否带会话 id；父进程环境变量是否会漏给 MCP 子进程；
- 权限模式有哪些，有没有 yolo；`request_permission` 的选项；哪些工具会请求权限；
- 用量在 `session/prompt` 响应里还是 `usage_update` 里；
- 凭据存放位置，怎么判断已登录；有没有不消耗额度的额度查询；
- 空会话会不会留下记录（agy 会，见 ANTIGRAVITY.md §12）；
- 订阅账号的条款是否限制第三方 agent 循环（决定要不要 `tosWarning` 和 `defaultCap`）。

### 第 3 类：不支持 ACP、CloudCLI 也没有

不写原生适配器。先找社区的 ACP 适配器，有就按第 2 类处理；没有就暂不接入。

## 4. 顺序

1. **第 0 步**：CoAgent 描述表（本仓库 `refactor/provider-registry`）和 fork ACP 工厂，各自用现有测试和 agy 回归验证。
2. 先接一个第 1 类（cursor 或 opencode），检验描述表够不够用。
3. 再接一个第 2 类，建议 Gemini CLI（和 agy 最像），检验 fork 工厂。
4. 之后每个新 harness 按固定流程走，可以做成 CoAgent 模板 `.coagent/templates/new-harness.md`。

前置条件：本机目前没有安装 cursor-agent、opencode、gemini、qwen 等 CLI，spike 前需要用户先安装并登录。凡是用 OAuth 订阅账号的，先确认条款，再决定是否需要风险提示和并发上限。
