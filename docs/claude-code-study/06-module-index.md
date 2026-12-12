# 源码模块索引

[研究报告](../claude-code-comparative-analysis.md) · [Nano 改进方案](../claude-code-nano-improvement-plan.md)

基线为 `claude-code-source-code@2ca5dda`。使用 `git ls-files -z` 枚举 1,952 个跟踪文件，逐一路径核对工作树存在性。其中 1,902 个在 `src/` 内，包括 35 个一级源码目录和 18 个源码根文件。每个跟踪路径在逐项清单中出现一次。

模块按一级目录、直接子族及根入口归档，`src/utils` 的直属文件按主要职责归类。各章对主要实现、关键入口和交叉行为提供源码证据。清单证明快照路径覆盖，逐文件清单的粒度是定位与职责归属，运行验证范围见研究报告。

## 顶层源码模块

| 模块 | 跟踪文件数 | 职责 | 章节 |
| --- | ---: | --- | --- |
| `src/assistant/` | 1 | 远端会话事件历史与游标分页 | [终端、平台与分发](05-terminal-platform-and-distribution.md) |
| `src/bootstrap/` | 1 | 进程级启动状态 | [运行时、请求和上下文](02-runtime-and-context.md) |
| `src/bridge/` | 31 | 远程会话桥接、工作项和子进程 | [终端、平台与分发](05-terminal-platform-and-distribution.md) |
| `src/buddy/` | 6 | 终端伴侣显示与反馈 | [终端、平台与分发](05-terminal-platform-and-distribution.md) |
| `src/cli/` | 19 | CLI 文本、结构化输入输出、处理器和传输 | [运行时、请求和上下文](02-runtime-and-context.md) |
| `src/commands/` | 207 | slash 命令与工作流入口，章内逐目录审计 | [工作流与扩展](04-workflows-and-extensions.md) |
| `src/components/` | 389 | 终端界面、审批、诊断、任务与交互组件 | [终端、平台与分发](05-terminal-platform-and-distribution.md) |
| `src/constants/` | 21 | 系统提示和共享配置常量 | [运行时、请求和上下文](02-runtime-and-context.md) |
| `src/context/` | 9 | React 侧的状态与会话投影 | [运行时、请求和上下文](02-runtime-and-context.md) |
| `src/coordinator/` | 1 | 会话角色协调 | [运行时、请求和上下文](02-runtime-and-context.md) |
| `src/entrypoints/` | 8 | CLI 初始化和 SDK 导出 | [运行时、请求和上下文](02-runtime-and-context.md) |
| `src/hooks/` | 104 | 界面生命周期、权限、消息和键盘订阅 | [终端、平台与分发](05-terminal-platform-and-distribution.md) |
| `src/ink/` | 96 | 节点、布局、屏幕、终端协议和交互原语 | [终端、平台与分发](05-terminal-platform-and-distribution.md) |
| `src/keybindings/` | 14 | 上下文快捷键、冲突检查与热更新 | [终端、平台与分发](05-terminal-platform-and-distribution.md) |
| `src/memdir/` | 8 | 项目记忆、索引、回忆和新鲜度 | [运行时、请求和上下文](02-runtime-and-context.md) |
| `src/migrations/` | 11 | 配置与客户端状态迁移 | [运行时、请求和上下文](02-runtime-and-context.md) |
| `src/moreright/` | 1 | 快照保留的界面接线 | [终端、平台与分发](05-terminal-platform-and-distribution.md) |
| `src/native-ts/` | 4 | 文件索引、差异与布局的本地底层辅助 | [工具与执行](03-tools-and-execution.md) |
| `src/outputStyles/` | 1 | 输出风格装配 | [运行时、请求和上下文](02-runtime-and-context.md) |
| `src/plugins/` | 2 | 插件和随包扩展 | [工作流与扩展](04-workflows-and-extensions.md) |
| `src/query/` | 4 | 查询预算、依赖和结束扩展 | [运行时、请求和上下文](02-runtime-and-context.md) |
| `src/remote/` | 4 | 远程会话与消息审批控制 | [终端、平台与分发](05-terminal-platform-and-distribution.md) |
| `src/schemas/` | 1 | Hook 运行时 schema | [运行时、请求和上下文](02-runtime-and-context.md) |
| `src/screens/` | 3 | REPL、恢复与诊断界面 | [终端、平台与分发](05-terminal-platform-and-distribution.md) |
| `src/server/` | 3 | 直接会话连接 | [终端、平台与分发](05-terminal-platform-and-distribution.md) |
| `src/services/` | 130 | 模型、执行、平台和产品服务，按子族路由 | [运行时、请求和上下文](02-runtime-and-context.md) · [工具与执行](03-tools-and-execution.md) · [工作流与扩展](04-workflows-and-extensions.md) · [终端、平台与分发](05-terminal-platform-and-distribution.md) |
| `src/skills/` | 20 | 项目、用户、随包和 MCP Skill | [工作流与扩展](04-workflows-and-extensions.md) |
| `src/state/` | 6 | 应用状态、选择器与 UI 投影 | [运行时、请求和上下文](02-runtime-and-context.md) |
| `src/tasks/` | 12 | 本地、远程与后台任务的结算 | [工具与执行](03-tools-and-execution.md) |
| `src/tools/` | 184 | 模型可调用工具，章内逐目录审计 | [工具与执行](03-tools-and-execution.md) |
| `src/types/` | 11 | 本地会话、命令、SDK 及生成协议类型 | [运行时、请求和上下文](02-runtime-and-context.md) |
| `src/upstreamproxy/` | 2 | 远端运行环境代理与连接生命周期 | [终端、平台与分发](05-terminal-platform-and-distribution.md) |
| `src/utils/` | 564 | 跨域公共方法及适配器，按子族路由 | [运行时、请求和上下文](02-runtime-and-context.md) · [工具与执行](03-tools-and-execution.md) · [工作流与扩展](04-workflows-and-extensions.md) · [终端、平台与分发](05-terminal-platform-and-distribution.md) |
| `src/vim/` | 5 | 模态输入与文本编辑 | [终端、平台与分发](05-terminal-platform-and-distribution.md) |
| `src/voice/` | 1 | 语音功能启用逻辑 | [终端、平台与分发](05-terminal-platform-and-distribution.md) |

## 源码根入口

| 路径 | 职责 | 章节 |
| --- | --- | --- |
| `src/commands.ts` | 命令聚合与可见性 | [工作流与扩展](04-workflows-and-extensions.md) |
| `src/context.ts` | 用户、工作区和系统上下文 | [运行时、请求和上下文](02-runtime-and-context.md) |
| `src/cost-tracker.ts` | 会话用量与成本累计 | [终端、平台与分发](05-terminal-platform-and-distribution.md) |
| `src/costHook.ts` | 成本状态接入界面 | [终端、平台与分发](05-terminal-platform-and-distribution.md) |
| `src/dialogLaunchers.tsx` | 交互对话框入口 | [终端、平台与分发](05-terminal-platform-and-distribution.md) |
| `src/history.ts` | 用户输入历史 | [终端、平台与分发](05-terminal-platform-and-distribution.md) |
| `src/ink.ts` | Ink 渲染入口 | [终端、平台与分发](05-terminal-platform-and-distribution.md) |
| `src/interactiveHelpers.tsx` | 交互启动及会话选择辅助 | [终端、平台与分发](05-terminal-platform-and-distribution.md) |
| `src/main.tsx` | 产品 CLI 启动与入口装配 | [运行时、请求和上下文](02-runtime-and-context.md) |
| `src/projectOnboardingState.ts` | 项目 onboarding 状态 | [终端、平台与分发](05-terminal-platform-and-distribution.md) |
| `src/query.ts` | 模型与工具循环及状态续转 | [运行时、请求和上下文](02-runtime-and-context.md) |
| `src/QueryEngine.ts` | 会话型查询引擎与 SDK 消息投影 | [运行时、请求和上下文](02-runtime-and-context.md) |
| `src/replLauncher.tsx` | REPL 懒加载与渲染入口 | [终端、平台与分发](05-terminal-platform-and-distribution.md) |
| `src/setup.ts` | 开始会话前的初始化 | [运行时、请求和上下文](02-runtime-and-context.md) |
| `src/Task.ts` | 任务状态与实现合同 | [工具与执行](03-tools-and-execution.md) |
| `src/tasks.ts` | 任务类型和实现注册 | [工具与执行](03-tools-and-execution.md) |
| `src/Tool.ts` | 工具声明、权限、进度与返回值合同 | [工具与执行](03-tools-and-execution.md) |
| `src/tools.ts` | 工具池与能力过滤 | [工具与执行](03-tools-and-execution.md) |

## 各模块文件清单

按折叠条目展开源码路径。每个条目的数字是当前分类下的跟踪文件数。

### `src/assistant/`

<details>
<summary>src/assistant 的直属文件 · 1 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/assistant/sessionHistory.ts
```

</details>

### `src/bootstrap/`

<details>
<summary>src/bootstrap 的直属文件 · 1 个文件</summary>

[运行时、请求和上下文](02-runtime-and-context.md)

```text
src/bootstrap/state.ts
```

</details>

### `src/bridge/`

<details>
<summary>src/bridge 的直属文件 · 31 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/bridge/bridgeApi.ts
src/bridge/bridgeConfig.ts
src/bridge/bridgeDebug.ts
src/bridge/bridgeEnabled.ts
src/bridge/bridgeMain.ts
src/bridge/bridgeMessaging.ts
src/bridge/bridgePermissionCallbacks.ts
src/bridge/bridgePointer.ts
src/bridge/bridgeStatusUtil.ts
src/bridge/bridgeUI.ts
src/bridge/capacityWake.ts
src/bridge/codeSessionApi.ts
src/bridge/createSession.ts
src/bridge/debugUtils.ts
src/bridge/envLessBridgeConfig.ts
src/bridge/flushGate.ts
src/bridge/inboundAttachments.ts
src/bridge/inboundMessages.ts
src/bridge/initReplBridge.ts
src/bridge/jwtUtils.ts
src/bridge/pollConfig.ts
src/bridge/pollConfigDefaults.ts
src/bridge/remoteBridgeCore.ts
src/bridge/replBridge.ts
src/bridge/replBridgeHandle.ts
src/bridge/replBridgeTransport.ts
src/bridge/sessionIdCompat.ts
src/bridge/sessionRunner.ts
src/bridge/trustedDevice.ts
src/bridge/types.ts
src/bridge/workSecret.ts
```

</details>

### `src/buddy/`

<details>
<summary>src/buddy 的直属文件 · 6 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/buddy/companion.ts
src/buddy/CompanionSprite.tsx
src/buddy/prompt.ts
src/buddy/sprites.ts
src/buddy/types.ts
src/buddy/useBuddyNotification.tsx
```

</details>

### `src/cli/`

<details>
<summary>src/cli 的直属文件 · 6 个文件</summary>

[运行时、请求和上下文](02-runtime-and-context.md)

```text
src/cli/exit.ts
src/cli/ndjsonSafeStringify.ts
src/cli/print.ts
src/cli/remoteIO.ts
src/cli/structuredIO.ts
src/cli/update.ts
```

</details>

<details>
<summary>src/cli/handlers · 6 个文件</summary>

[运行时、请求和上下文](02-runtime-and-context.md)

```text
src/cli/handlers/agents.ts
src/cli/handlers/auth.ts
src/cli/handlers/autoMode.ts
src/cli/handlers/mcp.tsx
src/cli/handlers/plugins.ts
src/cli/handlers/util.tsx
```

</details>

<details>
<summary>src/cli/transports · 7 个文件</summary>

[运行时、请求和上下文](02-runtime-and-context.md)

```text
src/cli/transports/ccrClient.ts
src/cli/transports/HybridTransport.ts
src/cli/transports/SerialBatchEventUploader.ts
src/cli/transports/SSETransport.ts
src/cli/transports/transportUtils.ts
src/cli/transports/WebSocketTransport.ts
src/cli/transports/WorkerStateUploader.ts
```

</details>

### `src/commands/`

<details>
<summary>src/commands 的直属文件 · 15 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/advisor.ts
src/commands/bridge-kick.ts
src/commands/brief.ts
src/commands/commit-push-pr.ts
src/commands/commit.ts
src/commands/createMovedToPluginCommand.ts
src/commands/init-verifiers.ts
src/commands/init.ts
src/commands/insights.ts
src/commands/install.tsx
src/commands/review.ts
src/commands/security-review.ts
src/commands/statusline.tsx
src/commands/ultraplan.tsx
src/commands/version.ts
```

</details>

<details>
<summary>src/commands/add-dir · 3 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/add-dir/add-dir.tsx
src/commands/add-dir/index.ts
src/commands/add-dir/validation.ts
```

</details>

<details>
<summary>src/commands/agents · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/agents/agents.tsx
src/commands/agents/index.ts
```

</details>

<details>
<summary>src/commands/ant-trace · 1 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/ant-trace/index.js
```

</details>

<details>
<summary>src/commands/autofix-pr · 1 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/autofix-pr/index.js
```

</details>

<details>
<summary>src/commands/backfill-sessions · 1 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/backfill-sessions/index.js
```

</details>

<details>
<summary>src/commands/branch · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/branch/branch.ts
src/commands/branch/index.ts
```

</details>

<details>
<summary>src/commands/break-cache · 1 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/break-cache/index.js
```

</details>

<details>
<summary>src/commands/bridge · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/bridge/bridge.tsx
src/commands/bridge/index.ts
```

</details>

<details>
<summary>src/commands/btw · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/btw/btw.tsx
src/commands/btw/index.ts
```

</details>

<details>
<summary>src/commands/bughunter · 1 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/bughunter/index.js
```

</details>

<details>
<summary>src/commands/chrome · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/chrome/chrome.tsx
src/commands/chrome/index.ts
```

</details>

<details>
<summary>src/commands/clear · 4 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/clear/caches.ts
src/commands/clear/clear.ts
src/commands/clear/conversation.ts
src/commands/clear/index.ts
```

</details>

<details>
<summary>src/commands/color · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/color/color.ts
src/commands/color/index.ts
```

</details>

<details>
<summary>src/commands/compact · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/compact/compact.ts
src/commands/compact/index.ts
```

</details>

<details>
<summary>src/commands/config · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/config/config.tsx
src/commands/config/index.ts
```

</details>

<details>
<summary>src/commands/context · 3 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/context/context-noninteractive.ts
src/commands/context/context.tsx
src/commands/context/index.ts
```

</details>

<details>
<summary>src/commands/copy · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/copy/copy.tsx
src/commands/copy/index.ts
```

</details>

<details>
<summary>src/commands/cost · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/cost/cost.ts
src/commands/cost/index.ts
```

</details>

<details>
<summary>src/commands/ctx_viz · 1 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/ctx_viz/index.js
```

</details>

<details>
<summary>src/commands/debug-tool-call · 1 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/debug-tool-call/index.js
```

</details>

<details>
<summary>src/commands/desktop · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/desktop/desktop.tsx
src/commands/desktop/index.ts
```

</details>

<details>
<summary>src/commands/diff · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/diff/diff.tsx
src/commands/diff/index.ts
```

</details>

<details>
<summary>src/commands/doctor · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/doctor/doctor.tsx
src/commands/doctor/index.ts
```

</details>

<details>
<summary>src/commands/effort · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/effort/effort.tsx
src/commands/effort/index.ts
```

</details>

<details>
<summary>src/commands/env · 1 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/env/index.js
```

</details>

<details>
<summary>src/commands/exit · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/exit/exit.tsx
src/commands/exit/index.ts
```

</details>

<details>
<summary>src/commands/export · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/export/export.tsx
src/commands/export/index.ts
```

</details>

<details>
<summary>src/commands/extra-usage · 4 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/extra-usage/extra-usage-core.ts
src/commands/extra-usage/extra-usage-noninteractive.ts
src/commands/extra-usage/extra-usage.tsx
src/commands/extra-usage/index.ts
```

</details>

<details>
<summary>src/commands/fast · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/fast/fast.tsx
src/commands/fast/index.ts
```

</details>

<details>
<summary>src/commands/feedback · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/feedback/feedback.tsx
src/commands/feedback/index.ts
```

</details>

<details>
<summary>src/commands/files · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/files/files.ts
src/commands/files/index.ts
```

</details>

<details>
<summary>src/commands/good-claude · 1 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/good-claude/index.js
```

</details>

<details>
<summary>src/commands/heapdump · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/heapdump/heapdump.ts
src/commands/heapdump/index.ts
```

</details>

<details>
<summary>src/commands/help · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/help/help.tsx
src/commands/help/index.ts
```

</details>

<details>
<summary>src/commands/hooks · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/hooks/hooks.tsx
src/commands/hooks/index.ts
```

</details>

<details>
<summary>src/commands/ide · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/ide/ide.tsx
src/commands/ide/index.ts
```

</details>

<details>
<summary>src/commands/install-github-app · 14 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/install-github-app/ApiKeyStep.tsx
src/commands/install-github-app/CheckExistingSecretStep.tsx
src/commands/install-github-app/CheckGitHubStep.tsx
src/commands/install-github-app/ChooseRepoStep.tsx
src/commands/install-github-app/CreatingStep.tsx
src/commands/install-github-app/ErrorStep.tsx
src/commands/install-github-app/ExistingWorkflowStep.tsx
src/commands/install-github-app/index.ts
src/commands/install-github-app/install-github-app.tsx
src/commands/install-github-app/InstallAppStep.tsx
src/commands/install-github-app/OAuthFlowStep.tsx
src/commands/install-github-app/setupGitHubActions.ts
src/commands/install-github-app/SuccessStep.tsx
src/commands/install-github-app/WarningsStep.tsx
```

</details>

<details>
<summary>src/commands/install-slack-app · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/install-slack-app/index.ts
src/commands/install-slack-app/install-slack-app.ts
```

</details>

<details>
<summary>src/commands/issue · 1 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/issue/index.js
```

</details>

<details>
<summary>src/commands/keybindings · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/keybindings/index.ts
src/commands/keybindings/keybindings.ts
```

</details>

<details>
<summary>src/commands/login · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/login/index.ts
src/commands/login/login.tsx
```

</details>

<details>
<summary>src/commands/logout · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/logout/index.ts
src/commands/logout/logout.tsx
```

</details>

<details>
<summary>src/commands/mcp · 4 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/mcp/addCommand.ts
src/commands/mcp/index.ts
src/commands/mcp/mcp.tsx
src/commands/mcp/xaaIdpCommand.ts
```

</details>

<details>
<summary>src/commands/memory · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/memory/index.ts
src/commands/memory/memory.tsx
```

</details>

<details>
<summary>src/commands/mobile · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/mobile/index.ts
src/commands/mobile/mobile.tsx
```

</details>

<details>
<summary>src/commands/mock-limits · 1 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/mock-limits/index.js
```

</details>

<details>
<summary>src/commands/model · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/model/index.ts
src/commands/model/model.tsx
```

</details>

<details>
<summary>src/commands/oauth-refresh · 1 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/oauth-refresh/index.js
```

</details>

<details>
<summary>src/commands/onboarding · 1 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/onboarding/index.js
```

</details>

<details>
<summary>src/commands/output-style · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/output-style/index.ts
src/commands/output-style/output-style.tsx
```

</details>

<details>
<summary>src/commands/passes · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/passes/index.ts
src/commands/passes/passes.tsx
```

</details>

<details>
<summary>src/commands/perf-issue · 1 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/perf-issue/index.js
```

</details>

<details>
<summary>src/commands/permissions · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/permissions/index.ts
src/commands/permissions/permissions.tsx
```

</details>

<details>
<summary>src/commands/plan · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/plan/index.ts
src/commands/plan/plan.tsx
```

</details>

<details>
<summary>src/commands/plugin · 17 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/plugin/AddMarketplace.tsx
src/commands/plugin/BrowseMarketplace.tsx
src/commands/plugin/DiscoverPlugins.tsx
src/commands/plugin/index.tsx
src/commands/plugin/ManageMarketplaces.tsx
src/commands/plugin/ManagePlugins.tsx
src/commands/plugin/parseArgs.ts
src/commands/plugin/plugin.tsx
src/commands/plugin/pluginDetailsHelpers.tsx
src/commands/plugin/PluginErrors.tsx
src/commands/plugin/PluginOptionsDialog.tsx
src/commands/plugin/PluginOptionsFlow.tsx
src/commands/plugin/PluginSettings.tsx
src/commands/plugin/PluginTrustWarning.tsx
src/commands/plugin/UnifiedInstalledCell.tsx
src/commands/plugin/usePagination.ts
src/commands/plugin/ValidatePlugin.tsx
```

</details>

<details>
<summary>src/commands/pr_comments · 1 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/pr_comments/index.ts
```

</details>

<details>
<summary>src/commands/privacy-settings · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/privacy-settings/index.ts
src/commands/privacy-settings/privacy-settings.tsx
```

</details>

<details>
<summary>src/commands/rate-limit-options · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/rate-limit-options/index.ts
src/commands/rate-limit-options/rate-limit-options.tsx
```

</details>

<details>
<summary>src/commands/release-notes · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/release-notes/index.ts
src/commands/release-notes/release-notes.ts
```

</details>

<details>
<summary>src/commands/reload-plugins · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/reload-plugins/index.ts
src/commands/reload-plugins/reload-plugins.ts
```

</details>

<details>
<summary>src/commands/remote-env · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/remote-env/index.ts
src/commands/remote-env/remote-env.tsx
```

</details>

<details>
<summary>src/commands/remote-setup · 3 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/remote-setup/api.ts
src/commands/remote-setup/index.ts
src/commands/remote-setup/remote-setup.tsx
```

</details>

<details>
<summary>src/commands/rename · 3 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/rename/generateSessionName.ts
src/commands/rename/index.ts
src/commands/rename/rename.ts
```

</details>

<details>
<summary>src/commands/reset-limits · 1 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/reset-limits/index.js
```

</details>

<details>
<summary>src/commands/resume · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/resume/index.ts
src/commands/resume/resume.tsx
```

</details>

<details>
<summary>src/commands/review · 4 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/review/reviewRemote.ts
src/commands/review/ultrareviewCommand.tsx
src/commands/review/ultrareviewEnabled.ts
src/commands/review/UltrareviewOverageDialog.tsx
```

</details>

<details>
<summary>src/commands/rewind · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/rewind/index.ts
src/commands/rewind/rewind.ts
```

</details>

<details>
<summary>src/commands/sandbox-toggle · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/sandbox-toggle/index.ts
src/commands/sandbox-toggle/sandbox-toggle.tsx
```

</details>

<details>
<summary>src/commands/session · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/session/index.ts
src/commands/session/session.tsx
```

</details>

<details>
<summary>src/commands/share · 1 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/share/index.js
```

</details>

<details>
<summary>src/commands/skills · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/skills/index.ts
src/commands/skills/skills.tsx
```

</details>

<details>
<summary>src/commands/stats · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/stats/index.ts
src/commands/stats/stats.tsx
```

</details>

<details>
<summary>src/commands/status · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/status/index.ts
src/commands/status/status.tsx
```

</details>

<details>
<summary>src/commands/stickers · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/stickers/index.ts
src/commands/stickers/stickers.ts
```

</details>

<details>
<summary>src/commands/summary · 1 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/summary/index.js
```

</details>

<details>
<summary>src/commands/tag · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/tag/index.ts
src/commands/tag/tag.tsx
```

</details>

<details>
<summary>src/commands/tasks · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/tasks/index.ts
src/commands/tasks/tasks.tsx
```

</details>

<details>
<summary>src/commands/teleport · 1 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/teleport/index.js
```

</details>

<details>
<summary>src/commands/terminalSetup · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/terminalSetup/index.ts
src/commands/terminalSetup/terminalSetup.tsx
```

</details>

<details>
<summary>src/commands/theme · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/theme/index.ts
src/commands/theme/theme.tsx
```

</details>

<details>
<summary>src/commands/thinkback · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/thinkback/index.ts
src/commands/thinkback/thinkback.tsx
```

</details>

<details>
<summary>src/commands/thinkback-play · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/thinkback-play/index.ts
src/commands/thinkback-play/thinkback-play.ts
```

</details>

<details>
<summary>src/commands/upgrade · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/upgrade/index.ts
src/commands/upgrade/upgrade.tsx
```

</details>

<details>
<summary>src/commands/usage · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/usage/index.ts
src/commands/usage/usage.tsx
```

</details>

<details>
<summary>src/commands/vim · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/vim/index.ts
src/commands/vim/vim.ts
```

</details>

<details>
<summary>src/commands/voice · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/commands/voice/index.ts
src/commands/voice/voice.ts
```

</details>

### `src/components/`

<details>
<summary>src/components 的直属文件 · 113 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/AgentProgressLine.tsx
src/components/App.tsx
src/components/ApproveApiKey.tsx
src/components/AutoModeOptInDialog.tsx
src/components/AutoUpdater.tsx
src/components/AutoUpdaterWrapper.tsx
src/components/AwsAuthStatusBox.tsx
src/components/BaseTextInput.tsx
src/components/BashModeProgress.tsx
src/components/BridgeDialog.tsx
src/components/BypassPermissionsModeDialog.tsx
src/components/ChannelDowngradeDialog.tsx
src/components/ClaudeInChromeOnboarding.tsx
src/components/ClaudeMdExternalIncludesDialog.tsx
src/components/ClickableImageRef.tsx
src/components/CompactSummary.tsx
src/components/ConfigurableShortcutHint.tsx
src/components/ConsoleOAuthFlow.tsx
src/components/ContextSuggestions.tsx
src/components/ContextVisualization.tsx
src/components/CoordinatorAgentStatus.tsx
src/components/CostThresholdDialog.tsx
src/components/CtrlOToExpand.tsx
src/components/DesktopHandoff.tsx
src/components/DevBar.tsx
src/components/DevChannelsDialog.tsx
src/components/DiagnosticsDisplay.tsx
src/components/EffortCallout.tsx
src/components/EffortIndicator.ts
src/components/ExitFlow.tsx
src/components/ExportDialog.tsx
src/components/FallbackToolUseErrorMessage.tsx
src/components/FallbackToolUseRejectedMessage.tsx
src/components/FastIcon.tsx
src/components/Feedback.tsx
src/components/FileEditToolDiff.tsx
src/components/FileEditToolUpdatedMessage.tsx
src/components/FileEditToolUseRejectedMessage.tsx
src/components/FilePathLink.tsx
src/components/FullscreenLayout.tsx
src/components/GlobalSearchDialog.tsx
src/components/HighlightedCode.tsx
src/components/HistorySearchDialog.tsx
src/components/IdeAutoConnectDialog.tsx
src/components/IdeOnboardingDialog.tsx
src/components/IdeStatusIndicator.tsx
src/components/IdleReturnDialog.tsx
src/components/InterruptedByUser.tsx
src/components/InvalidConfigDialog.tsx
src/components/InvalidSettingsDialog.tsx
src/components/KeybindingWarnings.tsx
src/components/LanguagePicker.tsx
src/components/LogSelector.tsx
src/components/Markdown.tsx
src/components/MarkdownTable.tsx
src/components/MCPServerApprovalDialog.tsx
src/components/MCPServerDesktopImportDialog.tsx
src/components/MCPServerDialogCopy.tsx
src/components/MCPServerMultiselectDialog.tsx
src/components/MemoryUsageIndicator.tsx
src/components/Message.tsx
src/components/messageActions.tsx
src/components/MessageModel.tsx
src/components/MessageResponse.tsx
src/components/MessageRow.tsx
src/components/Messages.tsx
src/components/MessageSelector.tsx
src/components/MessageTimestamp.tsx
src/components/ModelPicker.tsx
src/components/NativeAutoUpdater.tsx
src/components/NotebookEditToolUseRejectedMessage.tsx
src/components/OffscreenFreeze.tsx
src/components/Onboarding.tsx
src/components/OutputStylePicker.tsx
src/components/PackageManagerAutoUpdater.tsx
src/components/PrBadge.tsx
src/components/PressEnterToContinue.tsx
src/components/QuickOpenDialog.tsx
src/components/RemoteCallout.tsx
src/components/RemoteEnvironmentDialog.tsx
src/components/ResumeTask.tsx
src/components/SandboxViolationExpandedView.tsx
src/components/ScrollKeybindingHandler.tsx
src/components/SearchBox.tsx
src/components/SentryErrorBoundary.ts
src/components/SessionBackgroundHint.tsx
src/components/SessionPreview.tsx
src/components/ShowInIDEPrompt.tsx
src/components/SkillImprovementSurvey.tsx
src/components/Spinner.tsx
src/components/Stats.tsx
src/components/StatusLine.tsx
src/components/StatusNotices.tsx
src/components/StructuredDiff.tsx
src/components/StructuredDiffList.tsx
src/components/TagTabs.tsx
src/components/TaskListV2.tsx
src/components/TeammateViewHeader.tsx
src/components/TeleportError.tsx
src/components/TeleportProgress.tsx
src/components/TeleportRepoMismatchDialog.tsx
src/components/TeleportResumeWrapper.tsx
src/components/TeleportStash.tsx
src/components/TextInput.tsx
src/components/ThemePicker.tsx
src/components/ThinkingToggle.tsx
src/components/TokenWarning.tsx
src/components/ToolUseLoader.tsx
src/components/ValidationErrorsList.tsx
src/components/VimTextInput.tsx
src/components/VirtualMessageList.tsx
src/components/WorkflowMultiselectDialog.tsx
src/components/WorktreeExitDialog.tsx
```

</details>

<details>
<summary>src/components/agents · 26 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/agents/AgentDetail.tsx
src/components/agents/AgentEditor.tsx
src/components/agents/agentFileUtils.ts
src/components/agents/AgentNavigationFooter.tsx
src/components/agents/AgentsList.tsx
src/components/agents/AgentsMenu.tsx
src/components/agents/ColorPicker.tsx
src/components/agents/generateAgent.ts
src/components/agents/ModelSelector.tsx
src/components/agents/new-agent-creation/CreateAgentWizard.tsx
src/components/agents/new-agent-creation/wizard-steps/ColorStep.tsx
src/components/agents/new-agent-creation/wizard-steps/ConfirmStep.tsx
src/components/agents/new-agent-creation/wizard-steps/ConfirmStepWrapper.tsx
src/components/agents/new-agent-creation/wizard-steps/DescriptionStep.tsx
src/components/agents/new-agent-creation/wizard-steps/GenerateStep.tsx
src/components/agents/new-agent-creation/wizard-steps/LocationStep.tsx
src/components/agents/new-agent-creation/wizard-steps/MemoryStep.tsx
src/components/agents/new-agent-creation/wizard-steps/MethodStep.tsx
src/components/agents/new-agent-creation/wizard-steps/ModelStep.tsx
src/components/agents/new-agent-creation/wizard-steps/PromptStep.tsx
src/components/agents/new-agent-creation/wizard-steps/ToolsStep.tsx
src/components/agents/new-agent-creation/wizard-steps/TypeStep.tsx
src/components/agents/ToolSelector.tsx
src/components/agents/types.ts
src/components/agents/utils.ts
src/components/agents/validateAgent.ts
```

</details>

<details>
<summary>src/components/ClaudeCodeHint · 1 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/ClaudeCodeHint/PluginHintMenu.tsx
```

</details>

<details>
<summary>src/components/CustomSelect · 10 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/CustomSelect/index.ts
src/components/CustomSelect/option-map.ts
src/components/CustomSelect/select-input-option.tsx
src/components/CustomSelect/select-option.tsx
src/components/CustomSelect/select.tsx
src/components/CustomSelect/SelectMulti.tsx
src/components/CustomSelect/use-multi-select-state.ts
src/components/CustomSelect/use-select-input.ts
src/components/CustomSelect/use-select-navigation.ts
src/components/CustomSelect/use-select-state.ts
```

</details>

<details>
<summary>src/components/design-system · 16 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/design-system/Byline.tsx
src/components/design-system/color.ts
src/components/design-system/Dialog.tsx
src/components/design-system/Divider.tsx
src/components/design-system/FuzzyPicker.tsx
src/components/design-system/KeyboardShortcutHint.tsx
src/components/design-system/ListItem.tsx
src/components/design-system/LoadingState.tsx
src/components/design-system/Pane.tsx
src/components/design-system/ProgressBar.tsx
src/components/design-system/Ratchet.tsx
src/components/design-system/StatusIcon.tsx
src/components/design-system/Tabs.tsx
src/components/design-system/ThemedBox.tsx
src/components/design-system/ThemedText.tsx
src/components/design-system/ThemeProvider.tsx
```

</details>

<details>
<summary>src/components/DesktopUpsell · 1 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/DesktopUpsell/DesktopUpsellStartup.tsx
```

</details>

<details>
<summary>src/components/diff · 3 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/diff/DiffDetailView.tsx
src/components/diff/DiffDialog.tsx
src/components/diff/DiffFileList.tsx
```

</details>

<details>
<summary>src/components/FeedbackSurvey · 9 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/FeedbackSurvey/FeedbackSurvey.tsx
src/components/FeedbackSurvey/FeedbackSurveyView.tsx
src/components/FeedbackSurvey/submitTranscriptShare.ts
src/components/FeedbackSurvey/TranscriptSharePrompt.tsx
src/components/FeedbackSurvey/useDebouncedDigitInput.ts
src/components/FeedbackSurvey/useFeedbackSurvey.tsx
src/components/FeedbackSurvey/useMemorySurvey.tsx
src/components/FeedbackSurvey/usePostCompactSurvey.tsx
src/components/FeedbackSurvey/useSurveyState.tsx
```

</details>

<details>
<summary>src/components/grove · 1 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/grove/Grove.tsx
```

</details>

<details>
<summary>src/components/HelpV2 · 3 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/HelpV2/Commands.tsx
src/components/HelpV2/General.tsx
src/components/HelpV2/HelpV2.tsx
```

</details>

<details>
<summary>src/components/HighlightedCode · 1 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/HighlightedCode/Fallback.tsx
```

</details>

<details>
<summary>src/components/hooks · 6 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/hooks/HooksConfigMenu.tsx
src/components/hooks/PromptDialog.tsx
src/components/hooks/SelectEventMode.tsx
src/components/hooks/SelectHookMode.tsx
src/components/hooks/SelectMatcherMode.tsx
src/components/hooks/ViewHookMode.tsx
```

</details>

<details>
<summary>src/components/LogoV2 · 15 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/LogoV2/AnimatedAsterisk.tsx
src/components/LogoV2/AnimatedClawd.tsx
src/components/LogoV2/ChannelsNotice.tsx
src/components/LogoV2/Clawd.tsx
src/components/LogoV2/CondensedLogo.tsx
src/components/LogoV2/EmergencyTip.tsx
src/components/LogoV2/Feed.tsx
src/components/LogoV2/FeedColumn.tsx
src/components/LogoV2/feedConfigs.tsx
src/components/LogoV2/GuestPassesUpsell.tsx
src/components/LogoV2/LogoV2.tsx
src/components/LogoV2/Opus1mMergeNotice.tsx
src/components/LogoV2/OverageCreditUpsell.tsx
src/components/LogoV2/VoiceModeNotice.tsx
src/components/LogoV2/WelcomeV2.tsx
```

</details>

<details>
<summary>src/components/LspRecommendation · 1 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/LspRecommendation/LspRecommendationMenu.tsx
```

</details>

<details>
<summary>src/components/ManagedSettingsSecurityDialog · 2 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/ManagedSettingsSecurityDialog/ManagedSettingsSecurityDialog.tsx
src/components/ManagedSettingsSecurityDialog/utils.ts
```

</details>

<details>
<summary>src/components/mcp · 13 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/mcp/CapabilitiesSection.tsx
src/components/mcp/ElicitationDialog.tsx
src/components/mcp/index.ts
src/components/mcp/MCPAgentServerMenu.tsx
src/components/mcp/MCPListPanel.tsx
src/components/mcp/McpParsingWarnings.tsx
src/components/mcp/MCPReconnect.tsx
src/components/mcp/MCPRemoteServerMenu.tsx
src/components/mcp/MCPSettings.tsx
src/components/mcp/MCPStdioServerMenu.tsx
src/components/mcp/MCPToolDetailView.tsx
src/components/mcp/MCPToolListView.tsx
src/components/mcp/utils/reconnectHelpers.tsx
```

</details>

<details>
<summary>src/components/memory · 2 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/memory/MemoryFileSelector.tsx
src/components/memory/MemoryUpdateNotification.tsx
```

</details>

<details>
<summary>src/components/messages · 41 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/messages/AdvisorMessage.tsx
src/components/messages/AssistantRedactedThinkingMessage.tsx
src/components/messages/AssistantTextMessage.tsx
src/components/messages/AssistantThinkingMessage.tsx
src/components/messages/AssistantToolUseMessage.tsx
src/components/messages/AttachmentMessage.tsx
src/components/messages/CollapsedReadSearchContent.tsx
src/components/messages/CompactBoundaryMessage.tsx
src/components/messages/GroupedToolUseContent.tsx
src/components/messages/HighlightedThinkingText.tsx
src/components/messages/HookProgressMessage.tsx
src/components/messages/nullRenderingAttachments.ts
src/components/messages/PlanApprovalMessage.tsx
src/components/messages/RateLimitMessage.tsx
src/components/messages/ShutdownMessage.tsx
src/components/messages/SystemAPIErrorMessage.tsx
src/components/messages/SystemTextMessage.tsx
src/components/messages/TaskAssignmentMessage.tsx
src/components/messages/teamMemCollapsed.tsx
src/components/messages/teamMemSaved.ts
src/components/messages/UserAgentNotificationMessage.tsx
src/components/messages/UserBashInputMessage.tsx
src/components/messages/UserBashOutputMessage.tsx
src/components/messages/UserChannelMessage.tsx
src/components/messages/UserCommandMessage.tsx
src/components/messages/UserImageMessage.tsx
src/components/messages/UserLocalCommandOutputMessage.tsx
src/components/messages/UserMemoryInputMessage.tsx
src/components/messages/UserPlanMessage.tsx
src/components/messages/UserPromptMessage.tsx
src/components/messages/UserResourceUpdateMessage.tsx
src/components/messages/UserTeammateMessage.tsx
src/components/messages/UserTextMessage.tsx
src/components/messages/UserToolResultMessage/RejectedPlanMessage.tsx
src/components/messages/UserToolResultMessage/RejectedToolUseMessage.tsx
src/components/messages/UserToolResultMessage/UserToolCanceledMessage.tsx
src/components/messages/UserToolResultMessage/UserToolErrorMessage.tsx
src/components/messages/UserToolResultMessage/UserToolRejectMessage.tsx
src/components/messages/UserToolResultMessage/UserToolResultMessage.tsx
src/components/messages/UserToolResultMessage/UserToolSuccessMessage.tsx
src/components/messages/UserToolResultMessage/utils.tsx
```

</details>

<details>
<summary>src/components/Passes · 1 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/Passes/Passes.tsx
```

</details>

<details>
<summary>src/components/permissions · 51 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/permissions/AskUserQuestionPermissionRequest/AskUserQuestionPermissionRequest.tsx
src/components/permissions/AskUserQuestionPermissionRequest/PreviewBox.tsx
src/components/permissions/AskUserQuestionPermissionRequest/PreviewQuestionView.tsx
src/components/permissions/AskUserQuestionPermissionRequest/QuestionNavigationBar.tsx
src/components/permissions/AskUserQuestionPermissionRequest/QuestionView.tsx
src/components/permissions/AskUserQuestionPermissionRequest/SubmitQuestionsView.tsx
src/components/permissions/AskUserQuestionPermissionRequest/use-multiple-choice-state.ts
src/components/permissions/BashPermissionRequest/BashPermissionRequest.tsx
src/components/permissions/BashPermissionRequest/bashToolUseOptions.tsx
src/components/permissions/ComputerUseApproval/ComputerUseApproval.tsx
src/components/permissions/EnterPlanModePermissionRequest/EnterPlanModePermissionRequest.tsx
src/components/permissions/ExitPlanModePermissionRequest/ExitPlanModePermissionRequest.tsx
src/components/permissions/FallbackPermissionRequest.tsx
src/components/permissions/FileEditPermissionRequest/FileEditPermissionRequest.tsx
src/components/permissions/FilePermissionDialog/FilePermissionDialog.tsx
src/components/permissions/FilePermissionDialog/ideDiffConfig.ts
src/components/permissions/FilePermissionDialog/permissionOptions.tsx
src/components/permissions/FilePermissionDialog/useFilePermissionDialog.ts
src/components/permissions/FilePermissionDialog/usePermissionHandler.ts
src/components/permissions/FilesystemPermissionRequest/FilesystemPermissionRequest.tsx
src/components/permissions/FileWritePermissionRequest/FileWritePermissionRequest.tsx
src/components/permissions/FileWritePermissionRequest/FileWriteToolDiff.tsx
src/components/permissions/hooks.ts
src/components/permissions/NotebookEditPermissionRequest/NotebookEditPermissionRequest.tsx
src/components/permissions/NotebookEditPermissionRequest/NotebookEditToolDiff.tsx
src/components/permissions/PermissionDecisionDebugInfo.tsx
src/components/permissions/PermissionDialog.tsx
src/components/permissions/PermissionExplanation.tsx
src/components/permissions/PermissionPrompt.tsx
src/components/permissions/PermissionRequest.tsx
src/components/permissions/PermissionRequestTitle.tsx
src/components/permissions/PermissionRuleExplanation.tsx
src/components/permissions/PowerShellPermissionRequest/PowerShellPermissionRequest.tsx
src/components/permissions/PowerShellPermissionRequest/powershellToolUseOptions.tsx
src/components/permissions/rules/AddPermissionRules.tsx
src/components/permissions/rules/AddWorkspaceDirectory.tsx
src/components/permissions/rules/PermissionRuleDescription.tsx
src/components/permissions/rules/PermissionRuleInput.tsx
src/components/permissions/rules/PermissionRuleList.tsx
src/components/permissions/rules/RecentDenialsTab.tsx
src/components/permissions/rules/RemoveWorkspaceDirectory.tsx
src/components/permissions/rules/WorkspaceTab.tsx
src/components/permissions/SandboxPermissionRequest.tsx
src/components/permissions/SedEditPermissionRequest/SedEditPermissionRequest.tsx
src/components/permissions/shellPermissionHelpers.tsx
src/components/permissions/SkillPermissionRequest/SkillPermissionRequest.tsx
src/components/permissions/useShellPermissionFeedback.ts
src/components/permissions/utils.ts
src/components/permissions/WebFetchPermissionRequest/WebFetchPermissionRequest.tsx
src/components/permissions/WorkerBadge.tsx
src/components/permissions/WorkerPendingPermission.tsx
```

</details>

<details>
<summary>src/components/PromptInput · 21 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/PromptInput/HistorySearchInput.tsx
src/components/PromptInput/inputModes.ts
src/components/PromptInput/inputPaste.ts
src/components/PromptInput/IssueFlagBanner.tsx
src/components/PromptInput/Notifications.tsx
src/components/PromptInput/PromptInput.tsx
src/components/PromptInput/PromptInputFooter.tsx
src/components/PromptInput/PromptInputFooterLeftSide.tsx
src/components/PromptInput/PromptInputFooterSuggestions.tsx
src/components/PromptInput/PromptInputHelpMenu.tsx
src/components/PromptInput/PromptInputModeIndicator.tsx
src/components/PromptInput/PromptInputQueuedCommands.tsx
src/components/PromptInput/PromptInputStashNotice.tsx
src/components/PromptInput/SandboxPromptFooterHint.tsx
src/components/PromptInput/ShimmeredInput.tsx
src/components/PromptInput/useMaybeTruncateInput.ts
src/components/PromptInput/usePromptInputPlaceholder.ts
src/components/PromptInput/useShowFastIconHint.ts
src/components/PromptInput/useSwarmBanner.ts
src/components/PromptInput/utils.ts
src/components/PromptInput/VoiceIndicator.tsx
```

</details>

<details>
<summary>src/components/sandbox · 5 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/sandbox/SandboxConfigTab.tsx
src/components/sandbox/SandboxDependenciesTab.tsx
src/components/sandbox/SandboxDoctorSection.tsx
src/components/sandbox/SandboxOverridesTab.tsx
src/components/sandbox/SandboxSettings.tsx
```

</details>

<details>
<summary>src/components/Settings · 4 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/Settings/Config.tsx
src/components/Settings/Settings.tsx
src/components/Settings/Status.tsx
src/components/Settings/Usage.tsx
```

</details>

<details>
<summary>src/components/shell · 4 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/shell/ExpandShellOutputContext.tsx
src/components/shell/OutputLine.tsx
src/components/shell/ShellProgressMessage.tsx
src/components/shell/ShellTimeDisplay.tsx
```

</details>

<details>
<summary>src/components/skills · 1 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/skills/SkillsMenu.tsx
```

</details>

<details>
<summary>src/components/Spinner · 12 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/Spinner/FlashingChar.tsx
src/components/Spinner/GlimmerMessage.tsx
src/components/Spinner/index.ts
src/components/Spinner/ShimmerChar.tsx
src/components/Spinner/SpinnerAnimationRow.tsx
src/components/Spinner/SpinnerGlyph.tsx
src/components/Spinner/teammateSelectHint.ts
src/components/Spinner/TeammateSpinnerLine.tsx
src/components/Spinner/TeammateSpinnerTree.tsx
src/components/Spinner/useShimmerAnimation.ts
src/components/Spinner/useStalledAnimation.ts
src/components/Spinner/utils.ts
```

</details>

<details>
<summary>src/components/StructuredDiff · 2 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/StructuredDiff/colorDiff.ts
src/components/StructuredDiff/Fallback.tsx
```

</details>

<details>
<summary>src/components/tasks · 12 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/tasks/AsyncAgentDetailDialog.tsx
src/components/tasks/BackgroundTask.tsx
src/components/tasks/BackgroundTasksDialog.tsx
src/components/tasks/BackgroundTaskStatus.tsx
src/components/tasks/DreamDetailDialog.tsx
src/components/tasks/InProcessTeammateDetailDialog.tsx
src/components/tasks/RemoteSessionDetailDialog.tsx
src/components/tasks/RemoteSessionProgress.tsx
src/components/tasks/renderToolActivity.tsx
src/components/tasks/ShellDetailDialog.tsx
src/components/tasks/ShellProgress.tsx
src/components/tasks/taskStatusUtils.tsx
```

</details>

<details>
<summary>src/components/teams · 2 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/teams/TeamsDialog.tsx
src/components/teams/TeamStatus.tsx
```

</details>

<details>
<summary>src/components/TrustDialog · 2 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/TrustDialog/TrustDialog.tsx
src/components/TrustDialog/utils.ts
```

</details>

<details>
<summary>src/components/ui · 3 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/ui/OrderedList.tsx
src/components/ui/OrderedListItem.tsx
src/components/ui/TreeSelect.tsx
```

</details>

<details>
<summary>src/components/wizard · 5 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/components/wizard/index.ts
src/components/wizard/useWizard.ts
src/components/wizard/WizardDialogLayout.tsx
src/components/wizard/WizardNavigationFooter.tsx
src/components/wizard/WizardProvider.tsx
```

</details>

### `src/constants/`

<details>
<summary>src/constants 的直属文件 · 21 个文件</summary>

[运行时、请求和上下文](02-runtime-and-context.md)

```text
src/constants/apiLimits.ts
src/constants/betas.ts
src/constants/common.ts
src/constants/cyberRiskInstruction.ts
src/constants/errorIds.ts
src/constants/figures.ts
src/constants/files.ts
src/constants/github-app.ts
src/constants/keys.ts
src/constants/messages.ts
src/constants/oauth.ts
src/constants/outputStyles.ts
src/constants/product.ts
src/constants/prompts.ts
src/constants/spinnerVerbs.ts
src/constants/system.ts
src/constants/systemPromptSections.ts
src/constants/toolLimits.ts
src/constants/tools.ts
src/constants/turnCompletionVerbs.ts
src/constants/xml.ts
```

</details>

### `src/context/`

<details>
<summary>src/context 的直属文件 · 9 个文件</summary>

[运行时、请求和上下文](02-runtime-and-context.md)

```text
src/context/fpsMetrics.tsx
src/context/mailbox.tsx
src/context/modalContext.tsx
src/context/notifications.tsx
src/context/overlayContext.tsx
src/context/promptOverlayContext.tsx
src/context/QueuedMessageContext.tsx
src/context/stats.tsx
src/context/voice.tsx
```

</details>

### `src/coordinator/`

<details>
<summary>src/coordinator 的直属文件 · 1 个文件</summary>

[运行时、请求和上下文](02-runtime-and-context.md)

```text
src/coordinator/coordinatorMode.ts
```

</details>

### `src/entrypoints/`

<details>
<summary>src/entrypoints 的直属文件 · 5 个文件</summary>

[运行时、请求和上下文](02-runtime-and-context.md)

```text
src/entrypoints/agentSdkTypes.ts
src/entrypoints/cli.tsx
src/entrypoints/init.ts
src/entrypoints/mcp.ts
src/entrypoints/sandboxTypes.ts
```

</details>

<details>
<summary>src/entrypoints/sdk · 3 个文件</summary>

[运行时、请求和上下文](02-runtime-and-context.md)

```text
src/entrypoints/sdk/controlSchemas.ts
src/entrypoints/sdk/coreSchemas.ts
src/entrypoints/sdk/coreTypes.ts
```

</details>

### `src/hooks/`

<details>
<summary>src/hooks 的直属文件 · 83 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/hooks/fileSuggestions.ts
src/hooks/renderPlaceholder.ts
src/hooks/unifiedSuggestions.ts
src/hooks/useAfterFirstRender.ts
src/hooks/useApiKeyVerification.ts
src/hooks/useArrowKeyHistory.tsx
src/hooks/useAssistantHistory.ts
src/hooks/useAwaySummary.ts
src/hooks/useBackgroundTaskNavigation.ts
src/hooks/useBlink.ts
src/hooks/useCancelRequest.ts
src/hooks/useCanUseTool.tsx
src/hooks/useChromeExtensionNotification.tsx
src/hooks/useClaudeCodeHintRecommendation.tsx
src/hooks/useClipboardImageHint.ts
src/hooks/useCommandKeybindings.tsx
src/hooks/useCommandQueue.ts
src/hooks/useCopyOnSelect.ts
src/hooks/useDeferredHookMessages.ts
src/hooks/useDiffData.ts
src/hooks/useDiffInIDE.ts
src/hooks/useDirectConnect.ts
src/hooks/useDoublePress.ts
src/hooks/useDynamicConfig.ts
src/hooks/useElapsedTime.ts
src/hooks/useExitOnCtrlCD.ts
src/hooks/useExitOnCtrlCDWithKeybindings.ts
src/hooks/useFileHistorySnapshotInit.ts
src/hooks/useGlobalKeybindings.tsx
src/hooks/useHistorySearch.ts
src/hooks/useIdeAtMentioned.ts
src/hooks/useIdeConnectionStatus.ts
src/hooks/useIDEIntegration.tsx
src/hooks/useIdeLogging.ts
src/hooks/useIdeSelection.ts
src/hooks/useInboxPoller.ts
src/hooks/useInputBuffer.ts
src/hooks/useIssueFlagBanner.ts
src/hooks/useLogMessages.ts
src/hooks/useLspPluginRecommendation.tsx
src/hooks/useMailboxBridge.ts
src/hooks/useMainLoopModel.ts
src/hooks/useManagePlugins.ts
src/hooks/useMemoryUsage.ts
src/hooks/useMergedClients.ts
src/hooks/useMergedCommands.ts
src/hooks/useMergedTools.ts
src/hooks/useMinDisplayTime.ts
src/hooks/useNotifyAfterTimeout.ts
src/hooks/useOfficialMarketplaceNotification.tsx
src/hooks/usePasteHandler.ts
src/hooks/usePluginRecommendationBase.tsx
src/hooks/usePromptsFromClaudeInChrome.tsx
src/hooks/usePromptSuggestion.ts
src/hooks/usePrStatus.ts
src/hooks/useQueueProcessor.ts
src/hooks/useRemoteSession.ts
src/hooks/useReplBridge.tsx
src/hooks/useScheduledTasks.ts
src/hooks/useSearchInput.ts
src/hooks/useSessionBackgrounding.ts
src/hooks/useSettings.ts
src/hooks/useSettingsChange.ts
src/hooks/useSkillImprovementSurvey.ts
src/hooks/useSkillsChange.ts
src/hooks/useSSHSession.ts
src/hooks/useSwarmInitialization.ts
src/hooks/useSwarmPermissionPoller.ts
src/hooks/useTaskListWatcher.ts
src/hooks/useTasksV2.ts
src/hooks/useTeammateViewAutoExit.ts
src/hooks/useTeleportResume.tsx
src/hooks/useTerminalSize.ts
src/hooks/useTextInput.ts
src/hooks/useTimeout.ts
src/hooks/useTurnDiffs.ts
src/hooks/useTypeahead.tsx
src/hooks/useUpdateNotification.ts
src/hooks/useVimInput.ts
src/hooks/useVirtualScroll.ts
src/hooks/useVoice.ts
src/hooks/useVoiceEnabled.ts
src/hooks/useVoiceIntegration.tsx
```

</details>

<details>
<summary>src/hooks/notifs · 16 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/hooks/notifs/useAutoModeUnavailableNotification.ts
src/hooks/notifs/useCanSwitchToExistingSubscription.tsx
src/hooks/notifs/useDeprecationWarningNotification.tsx
src/hooks/notifs/useFastModeNotification.tsx
src/hooks/notifs/useIDEStatusIndicator.tsx
src/hooks/notifs/useInstallMessages.tsx
src/hooks/notifs/useLspInitializationNotification.tsx
src/hooks/notifs/useMcpConnectivityStatus.tsx
src/hooks/notifs/useModelMigrationNotifications.tsx
src/hooks/notifs/useNpmDeprecationNotification.tsx
src/hooks/notifs/usePluginAutoupdateNotification.tsx
src/hooks/notifs/usePluginInstallationStatus.tsx
src/hooks/notifs/useRateLimitWarningNotification.tsx
src/hooks/notifs/useSettingsErrors.tsx
src/hooks/notifs/useStartupNotification.ts
src/hooks/notifs/useTeammateShutdownNotification.ts
```

</details>

<details>
<summary>src/hooks/toolPermission · 5 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/hooks/toolPermission/handlers/coordinatorHandler.ts
src/hooks/toolPermission/handlers/interactiveHandler.ts
src/hooks/toolPermission/handlers/swarmWorkerHandler.ts
src/hooks/toolPermission/PermissionContext.ts
src/hooks/toolPermission/permissionLogging.ts
```

</details>

### `src/ink/`

<details>
<summary>src/ink 的直属文件 · 43 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/ink/Ansi.tsx
src/ink/bidi.ts
src/ink/clearTerminal.ts
src/ink/colorize.ts
src/ink/constants.ts
src/ink/dom.ts
src/ink/focus.ts
src/ink/frame.ts
src/ink/get-max-width.ts
src/ink/hit-test.ts
src/ink/ink.tsx
src/ink/instances.ts
src/ink/line-width-cache.ts
src/ink/log-update.ts
src/ink/measure-element.ts
src/ink/measure-text.ts
src/ink/node-cache.ts
src/ink/optimizer.ts
src/ink/output.ts
src/ink/parse-keypress.ts
src/ink/reconciler.ts
src/ink/render-border.ts
src/ink/render-node-to-output.ts
src/ink/render-to-screen.ts
src/ink/renderer.ts
src/ink/root.ts
src/ink/screen.ts
src/ink/searchHighlight.ts
src/ink/selection.ts
src/ink/squash-text-nodes.ts
src/ink/stringWidth.ts
src/ink/styles.ts
src/ink/supports-hyperlinks.ts
src/ink/tabstops.ts
src/ink/terminal-focus-state.ts
src/ink/terminal-querier.ts
src/ink/terminal.ts
src/ink/termio.ts
src/ink/useTerminalNotification.ts
src/ink/warn.ts
src/ink/widest-line.ts
src/ink/wrap-text.ts
src/ink/wrapAnsi.ts
```

</details>

<details>
<summary>src/ink/components · 18 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/ink/components/AlternateScreen.tsx
src/ink/components/App.tsx
src/ink/components/AppContext.ts
src/ink/components/Box.tsx
src/ink/components/Button.tsx
src/ink/components/ClockContext.tsx
src/ink/components/CursorDeclarationContext.ts
src/ink/components/ErrorOverview.tsx
src/ink/components/Link.tsx
src/ink/components/Newline.tsx
src/ink/components/NoSelect.tsx
src/ink/components/RawAnsi.tsx
src/ink/components/ScrollBox.tsx
src/ink/components/Spacer.tsx
src/ink/components/StdinContext.ts
src/ink/components/TerminalFocusContext.tsx
src/ink/components/TerminalSizeContext.tsx
src/ink/components/Text.tsx
```

</details>

<details>
<summary>src/ink/events · 10 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/ink/events/click-event.ts
src/ink/events/dispatcher.ts
src/ink/events/emitter.ts
src/ink/events/event-handlers.ts
src/ink/events/event.ts
src/ink/events/focus-event.ts
src/ink/events/input-event.ts
src/ink/events/keyboard-event.ts
src/ink/events/terminal-event.ts
src/ink/events/terminal-focus-event.ts
```

</details>

<details>
<summary>src/ink/hooks · 12 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/ink/hooks/use-animation-frame.ts
src/ink/hooks/use-app.ts
src/ink/hooks/use-declared-cursor.ts
src/ink/hooks/use-input.ts
src/ink/hooks/use-interval.ts
src/ink/hooks/use-search-highlight.ts
src/ink/hooks/use-selection.ts
src/ink/hooks/use-stdin.ts
src/ink/hooks/use-tab-status.ts
src/ink/hooks/use-terminal-focus.ts
src/ink/hooks/use-terminal-title.ts
src/ink/hooks/use-terminal-viewport.ts
```

</details>

<details>
<summary>src/ink/layout · 4 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/ink/layout/engine.ts
src/ink/layout/geometry.ts
src/ink/layout/node.ts
src/ink/layout/yoga.ts
```

</details>

<details>
<summary>src/ink/termio · 9 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/ink/termio/ansi.ts
src/ink/termio/csi.ts
src/ink/termio/dec.ts
src/ink/termio/esc.ts
src/ink/termio/osc.ts
src/ink/termio/parser.ts
src/ink/termio/sgr.ts
src/ink/termio/tokenize.ts
src/ink/termio/types.ts
```

</details>

### `src/keybindings/`

<details>
<summary>src/keybindings 的直属文件 · 14 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/keybindings/defaultBindings.ts
src/keybindings/KeybindingContext.tsx
src/keybindings/KeybindingProviderSetup.tsx
src/keybindings/loadUserBindings.ts
src/keybindings/match.ts
src/keybindings/parser.ts
src/keybindings/reservedShortcuts.ts
src/keybindings/resolver.ts
src/keybindings/schema.ts
src/keybindings/shortcutFormat.ts
src/keybindings/template.ts
src/keybindings/useKeybinding.ts
src/keybindings/useShortcutDisplay.ts
src/keybindings/validate.ts
```

</details>

### `src/memdir/`

<details>
<summary>src/memdir 的直属文件 · 8 个文件</summary>

[运行时、请求和上下文](02-runtime-and-context.md)

```text
src/memdir/findRelevantMemories.ts
src/memdir/memdir.ts
src/memdir/memoryAge.ts
src/memdir/memoryScan.ts
src/memdir/memoryTypes.ts
src/memdir/paths.ts
src/memdir/teamMemPaths.ts
src/memdir/teamMemPrompts.ts
```

</details>

### `src/migrations/`

<details>
<summary>src/migrations 的直属文件 · 11 个文件</summary>

[运行时、请求和上下文](02-runtime-and-context.md)

```text
src/migrations/migrateAutoUpdatesToSettings.ts
src/migrations/migrateBypassPermissionsAcceptedToSettings.ts
src/migrations/migrateEnableAllProjectMcpServersToSettings.ts
src/migrations/migrateFennecToOpus.ts
src/migrations/migrateLegacyOpusToCurrent.ts
src/migrations/migrateOpusToOpus1m.ts
src/migrations/migrateReplBridgeEnabledToRemoteControlAtStartup.ts
src/migrations/migrateSonnet1mToSonnet45.ts
src/migrations/migrateSonnet45ToSonnet46.ts
src/migrations/resetAutoModeOptInForDefaultOffer.ts
src/migrations/resetProToOpusDefault.ts
```

</details>

### `src/moreright/`

<details>
<summary>src/moreright 的直属文件 · 1 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/moreright/useMoreRight.tsx
```

</details>

### `src/native-ts/`

<details>
<summary>src/native-ts/color-diff · 1 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/native-ts/color-diff/index.ts
```

</details>

<details>
<summary>src/native-ts/file-index · 1 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/native-ts/file-index/index.ts
```

</details>

<details>
<summary>src/native-ts/yoga-layout · 2 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/native-ts/yoga-layout/enums.ts
src/native-ts/yoga-layout/index.ts
```

</details>

### `src/outputStyles/`

<details>
<summary>src/outputStyles 的直属文件 · 1 个文件</summary>

[运行时、请求和上下文](02-runtime-and-context.md)

```text
src/outputStyles/loadOutputStylesDir.ts
```

</details>

### `src/plugins/`

<details>
<summary>src/plugins 的直属文件 · 1 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/plugins/builtinPlugins.ts
```

</details>

<details>
<summary>src/plugins/bundled · 1 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/plugins/bundled/index.ts
```

</details>

### `src/query/`

<details>
<summary>src/query 的直属文件 · 4 个文件</summary>

[运行时、请求和上下文](02-runtime-and-context.md)

```text
src/query/config.ts
src/query/deps.ts
src/query/stopHooks.ts
src/query/tokenBudget.ts
```

</details>

### `src/remote/`

<details>
<summary>src/remote 的直属文件 · 4 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/remote/remotePermissionBridge.ts
src/remote/RemoteSessionManager.ts
src/remote/sdkMessageAdapter.ts
src/remote/SessionsWebSocket.ts
```

</details>

### `src/schemas/`

<details>
<summary>src/schemas 的直属文件 · 1 个文件</summary>

[运行时、请求和上下文](02-runtime-and-context.md)

```text
src/schemas/hooks.ts
```

</details>

### `src/screens/`

<details>
<summary>src/screens 的直属文件 · 3 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/screens/Doctor.tsx
src/screens/REPL.tsx
src/screens/ResumeConversation.tsx
```

</details>

### `src/server/`

<details>
<summary>src/server 的直属文件 · 3 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/server/createDirectConnectSession.ts
src/server/directConnectManager.ts
src/server/types.ts
```

</details>

### `src/services/`

<details>
<summary>src/services 的直属文件 · 工具与执行 · 1 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/services/diagnosticTracking.ts
```

</details>

<details>
<summary>src/services 的直属文件 · 工具与执行 · 1 个文件</summary>

[工具与执行](03-tools-and-execution.md) · [工作流与扩展](04-workflows-and-extensions.md)

```text
src/services/mcpServerApproval.tsx
```

</details>

<details>
<summary>src/services 的直属文件 · 终端、平台与分发 · 14 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/services/awaySummary.ts
src/services/claudeAiLimits.ts
src/services/claudeAiLimitsHook.ts
src/services/internalLogging.ts
src/services/mockRateLimits.ts
src/services/notifier.ts
src/services/preventSleep.ts
src/services/rateLimitMessages.ts
src/services/rateLimitMocking.ts
src/services/tokenEstimation.ts
src/services/vcr.ts
src/services/voice.ts
src/services/voiceKeyterms.ts
src/services/voiceStreamSTT.ts
```

</details>

<details>
<summary>src/services/AgentSummary · 1 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/services/AgentSummary/agentSummary.ts
```

</details>

<details>
<summary>src/services/analytics · 9 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/services/analytics/config.ts
src/services/analytics/datadog.ts
src/services/analytics/firstPartyEventLogger.ts
src/services/analytics/firstPartyEventLoggingExporter.ts
src/services/analytics/growthbook.ts
src/services/analytics/index.ts
src/services/analytics/metadata.ts
src/services/analytics/sink.ts
src/services/analytics/sinkKillswitch.ts
```

</details>

<details>
<summary>src/services/api · 20 个文件</summary>

[运行时、请求和上下文](02-runtime-and-context.md)

```text
src/services/api/adminRequests.ts
src/services/api/bootstrap.ts
src/services/api/claude.ts
src/services/api/client.ts
src/services/api/dumpPrompts.ts
src/services/api/emptyUsage.ts
src/services/api/errors.ts
src/services/api/errorUtils.ts
src/services/api/filesApi.ts
src/services/api/firstTokenDate.ts
src/services/api/grove.ts
src/services/api/logging.ts
src/services/api/metricsOptOut.ts
src/services/api/overageCreditGrant.ts
src/services/api/promptCacheBreakDetection.ts
src/services/api/referral.ts
src/services/api/sessionIngress.ts
src/services/api/ultrareviewQuota.ts
src/services/api/usage.ts
src/services/api/withRetry.ts
```

</details>

<details>
<summary>src/services/autoDream · 4 个文件</summary>

[运行时、请求和上下文](02-runtime-and-context.md)

```text
src/services/autoDream/autoDream.ts
src/services/autoDream/config.ts
src/services/autoDream/consolidationLock.ts
src/services/autoDream/consolidationPrompt.ts
```

</details>

<details>
<summary>src/services/compact · 11 个文件</summary>

[运行时、请求和上下文](02-runtime-and-context.md)

```text
src/services/compact/apiMicrocompact.ts
src/services/compact/autoCompact.ts
src/services/compact/compact.ts
src/services/compact/compactWarningHook.ts
src/services/compact/compactWarningState.ts
src/services/compact/grouping.ts
src/services/compact/microCompact.ts
src/services/compact/postCompactCleanup.ts
src/services/compact/prompt.ts
src/services/compact/sessionMemoryCompact.ts
src/services/compact/timeBasedMCConfig.ts
```

</details>

<details>
<summary>src/services/extractMemories · 2 个文件</summary>

[运行时、请求和上下文](02-runtime-and-context.md)

```text
src/services/extractMemories/extractMemories.ts
src/services/extractMemories/prompts.ts
```

</details>

<details>
<summary>src/services/lsp · 7 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/services/lsp/config.ts
src/services/lsp/LSPClient.ts
src/services/lsp/LSPDiagnosticRegistry.ts
src/services/lsp/LSPServerInstance.ts
src/services/lsp/LSPServerManager.ts
src/services/lsp/manager.ts
src/services/lsp/passiveFeedback.ts
```

</details>

<details>
<summary>src/services/MagicDocs · 2 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/services/MagicDocs/magicDocs.ts
src/services/MagicDocs/prompts.ts
```

</details>

<details>
<summary>src/services/mcp · 23 个文件</summary>

[工具与执行](03-tools-and-execution.md) · [工作流与扩展](04-workflows-and-extensions.md)

```text
src/services/mcp/auth.ts
src/services/mcp/channelAllowlist.ts
src/services/mcp/channelNotification.ts
src/services/mcp/channelPermissions.ts
src/services/mcp/claudeai.ts
src/services/mcp/client.ts
src/services/mcp/config.ts
src/services/mcp/elicitationHandler.ts
src/services/mcp/envExpansion.ts
src/services/mcp/headersHelper.ts
src/services/mcp/InProcessTransport.ts
src/services/mcp/MCPConnectionManager.tsx
src/services/mcp/mcpStringUtils.ts
src/services/mcp/normalization.ts
src/services/mcp/oauthPort.ts
src/services/mcp/officialRegistry.ts
src/services/mcp/SdkControlTransport.ts
src/services/mcp/types.ts
src/services/mcp/useManageMCPConnections.ts
src/services/mcp/utils.ts
src/services/mcp/vscodeSdkMcp.ts
src/services/mcp/xaa.ts
src/services/mcp/xaaIdpLogin.ts
```

</details>

<details>
<summary>src/services/oauth · 5 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/services/oauth/auth-code-listener.ts
src/services/oauth/client.ts
src/services/oauth/crypto.ts
src/services/oauth/getOauthProfile.ts
src/services/oauth/index.ts
```

</details>

<details>
<summary>src/services/plugins · 3 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/services/plugins/pluginCliCommands.ts
src/services/plugins/PluginInstallationManager.ts
src/services/plugins/pluginOperations.ts
```

</details>

<details>
<summary>src/services/policyLimits · 2 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/services/policyLimits/index.ts
src/services/policyLimits/types.ts
```

</details>

<details>
<summary>src/services/PromptSuggestion · 2 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/services/PromptSuggestion/promptSuggestion.ts
src/services/PromptSuggestion/speculation.ts
```

</details>

<details>
<summary>src/services/remoteManagedSettings · 5 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/services/remoteManagedSettings/index.ts
src/services/remoteManagedSettings/securityCheck.tsx
src/services/remoteManagedSettings/syncCache.ts
src/services/remoteManagedSettings/syncCacheState.ts
src/services/remoteManagedSettings/types.ts
```

</details>

<details>
<summary>src/services/SessionMemory · 3 个文件</summary>

[运行时、请求和上下文](02-runtime-and-context.md)

```text
src/services/SessionMemory/prompts.ts
src/services/SessionMemory/sessionMemory.ts
src/services/SessionMemory/sessionMemoryUtils.ts
```

</details>

<details>
<summary>src/services/settingsSync · 2 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/services/settingsSync/index.ts
src/services/settingsSync/types.ts
```

</details>

<details>
<summary>src/services/teamMemorySync · 5 个文件</summary>

[运行时、请求和上下文](02-runtime-and-context.md)

```text
src/services/teamMemorySync/index.ts
src/services/teamMemorySync/secretScanner.ts
src/services/teamMemorySync/teamMemSecretGuard.ts
src/services/teamMemorySync/types.ts
src/services/teamMemorySync/watcher.ts
```

</details>

<details>
<summary>src/services/tips · 3 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/services/tips/tipHistory.ts
src/services/tips/tipRegistry.ts
src/services/tips/tipScheduler.ts
```

</details>

<details>
<summary>src/services/tools · 4 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/services/tools/StreamingToolExecutor.ts
src/services/tools/toolExecution.ts
src/services/tools/toolHooks.ts
src/services/tools/toolOrchestration.ts
```

</details>

<details>
<summary>src/services/toolUseSummary · 1 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/services/toolUseSummary/toolUseSummaryGenerator.ts
```

</details>

### `src/skills/`

<details>
<summary>src/skills 的直属文件 · 3 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/skills/bundledSkills.ts
src/skills/loadSkillsDir.ts
src/skills/mcpSkillBuilders.ts
```

</details>

<details>
<summary>src/skills/bundled · 17 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/skills/bundled/batch.ts
src/skills/bundled/claudeApi.ts
src/skills/bundled/claudeApiContent.ts
src/skills/bundled/claudeInChrome.ts
src/skills/bundled/debug.ts
src/skills/bundled/index.ts
src/skills/bundled/keybindings.ts
src/skills/bundled/loop.ts
src/skills/bundled/loremIpsum.ts
src/skills/bundled/remember.ts
src/skills/bundled/scheduleRemoteAgents.ts
src/skills/bundled/simplify.ts
src/skills/bundled/skillify.ts
src/skills/bundled/stuck.ts
src/skills/bundled/updateConfig.ts
src/skills/bundled/verify.ts
src/skills/bundled/verifyContent.ts
```

</details>

### `src/state/`

<details>
<summary>src/state 的直属文件 · 6 个文件</summary>

[运行时、请求和上下文](02-runtime-and-context.md)

```text
src/state/AppState.tsx
src/state/AppStateStore.ts
src/state/onChangeAppState.ts
src/state/selectors.ts
src/state/store.ts
src/state/teammateViewHelpers.ts
```

</details>

### `src/tasks/`

<details>
<summary>src/tasks 的直属文件 · 4 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tasks/LocalMainSessionTask.ts
src/tasks/pillLabel.ts
src/tasks/stopTask.ts
src/tasks/types.ts
```

</details>

<details>
<summary>src/tasks/DreamTask · 1 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tasks/DreamTask/DreamTask.ts
```

</details>

<details>
<summary>src/tasks/InProcessTeammateTask · 2 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tasks/InProcessTeammateTask/InProcessTeammateTask.tsx
src/tasks/InProcessTeammateTask/types.ts
```

</details>

<details>
<summary>src/tasks/LocalAgentTask · 1 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tasks/LocalAgentTask/LocalAgentTask.tsx
```

</details>

<details>
<summary>src/tasks/LocalShellTask · 3 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tasks/LocalShellTask/guards.ts
src/tasks/LocalShellTask/killShellTasks.ts
src/tasks/LocalShellTask/LocalShellTask.tsx
```

</details>

<details>
<summary>src/tasks/RemoteAgentTask · 1 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tasks/RemoteAgentTask/RemoteAgentTask.tsx
```

</details>

### `src/tools/`

<details>
<summary>src/tools 的直属文件 · 1 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/utils.ts
```

</details>

<details>
<summary>src/tools/AgentTool · 20 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/AgentTool/agentColorManager.ts
src/tools/AgentTool/agentDisplay.ts
src/tools/AgentTool/agentMemory.ts
src/tools/AgentTool/agentMemorySnapshot.ts
src/tools/AgentTool/AgentTool.tsx
src/tools/AgentTool/agentToolUtils.ts
src/tools/AgentTool/built-in/claudeCodeGuideAgent.ts
src/tools/AgentTool/built-in/exploreAgent.ts
src/tools/AgentTool/built-in/generalPurposeAgent.ts
src/tools/AgentTool/built-in/planAgent.ts
src/tools/AgentTool/built-in/statuslineSetup.ts
src/tools/AgentTool/built-in/verificationAgent.ts
src/tools/AgentTool/builtInAgents.ts
src/tools/AgentTool/constants.ts
src/tools/AgentTool/forkSubagent.ts
src/tools/AgentTool/loadAgentsDir.ts
src/tools/AgentTool/prompt.ts
src/tools/AgentTool/resumeAgent.ts
src/tools/AgentTool/runAgent.ts
src/tools/AgentTool/UI.tsx
```

</details>

<details>
<summary>src/tools/AskUserQuestionTool · 2 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/AskUserQuestionTool/AskUserQuestionTool.tsx
src/tools/AskUserQuestionTool/prompt.ts
```

</details>

<details>
<summary>src/tools/BashTool · 18 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/BashTool/bashCommandHelpers.ts
src/tools/BashTool/bashPermissions.ts
src/tools/BashTool/bashSecurity.ts
src/tools/BashTool/BashTool.tsx
src/tools/BashTool/BashToolResultMessage.tsx
src/tools/BashTool/commandSemantics.ts
src/tools/BashTool/commentLabel.ts
src/tools/BashTool/destructiveCommandWarning.ts
src/tools/BashTool/modeValidation.ts
src/tools/BashTool/pathValidation.ts
src/tools/BashTool/prompt.ts
src/tools/BashTool/readOnlyValidation.ts
src/tools/BashTool/sedEditParser.ts
src/tools/BashTool/sedValidation.ts
src/tools/BashTool/shouldUseSandbox.ts
src/tools/BashTool/toolName.ts
src/tools/BashTool/UI.tsx
src/tools/BashTool/utils.ts
```

</details>

<details>
<summary>src/tools/BriefTool · 5 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/BriefTool/attachments.ts
src/tools/BriefTool/BriefTool.ts
src/tools/BriefTool/prompt.ts
src/tools/BriefTool/UI.tsx
src/tools/BriefTool/upload.ts
```

</details>

<details>
<summary>src/tools/ConfigTool · 5 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/ConfigTool/ConfigTool.ts
src/tools/ConfigTool/constants.ts
src/tools/ConfigTool/prompt.ts
src/tools/ConfigTool/supportedSettings.ts
src/tools/ConfigTool/UI.tsx
```

</details>

<details>
<summary>src/tools/EnterPlanModeTool · 4 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/EnterPlanModeTool/constants.ts
src/tools/EnterPlanModeTool/EnterPlanModeTool.ts
src/tools/EnterPlanModeTool/prompt.ts
src/tools/EnterPlanModeTool/UI.tsx
```

</details>

<details>
<summary>src/tools/EnterWorktreeTool · 4 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/EnterWorktreeTool/constants.ts
src/tools/EnterWorktreeTool/EnterWorktreeTool.ts
src/tools/EnterWorktreeTool/prompt.ts
src/tools/EnterWorktreeTool/UI.tsx
```

</details>

<details>
<summary>src/tools/ExitPlanModeTool · 4 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/ExitPlanModeTool/constants.ts
src/tools/ExitPlanModeTool/ExitPlanModeV2Tool.ts
src/tools/ExitPlanModeTool/prompt.ts
src/tools/ExitPlanModeTool/UI.tsx
```

</details>

<details>
<summary>src/tools/ExitWorktreeTool · 4 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/ExitWorktreeTool/constants.ts
src/tools/ExitWorktreeTool/ExitWorktreeTool.ts
src/tools/ExitWorktreeTool/prompt.ts
src/tools/ExitWorktreeTool/UI.tsx
```

</details>

<details>
<summary>src/tools/FileEditTool · 6 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/FileEditTool/constants.ts
src/tools/FileEditTool/FileEditTool.ts
src/tools/FileEditTool/prompt.ts
src/tools/FileEditTool/types.ts
src/tools/FileEditTool/UI.tsx
src/tools/FileEditTool/utils.ts
```

</details>

<details>
<summary>src/tools/FileReadTool · 5 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/FileReadTool/FileReadTool.ts
src/tools/FileReadTool/imageProcessor.ts
src/tools/FileReadTool/limits.ts
src/tools/FileReadTool/prompt.ts
src/tools/FileReadTool/UI.tsx
```

</details>

<details>
<summary>src/tools/FileWriteTool · 3 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/FileWriteTool/FileWriteTool.ts
src/tools/FileWriteTool/prompt.ts
src/tools/FileWriteTool/UI.tsx
```

</details>

<details>
<summary>src/tools/GlobTool · 3 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/GlobTool/GlobTool.ts
src/tools/GlobTool/prompt.ts
src/tools/GlobTool/UI.tsx
```

</details>

<details>
<summary>src/tools/GrepTool · 3 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/GrepTool/GrepTool.ts
src/tools/GrepTool/prompt.ts
src/tools/GrepTool/UI.tsx
```

</details>

<details>
<summary>src/tools/ListMcpResourcesTool · 3 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/ListMcpResourcesTool/ListMcpResourcesTool.ts
src/tools/ListMcpResourcesTool/prompt.ts
src/tools/ListMcpResourcesTool/UI.tsx
```

</details>

<details>
<summary>src/tools/LSPTool · 6 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/LSPTool/formatters.ts
src/tools/LSPTool/LSPTool.ts
src/tools/LSPTool/prompt.ts
src/tools/LSPTool/schemas.ts
src/tools/LSPTool/symbolContext.ts
src/tools/LSPTool/UI.tsx
```

</details>

<details>
<summary>src/tools/McpAuthTool · 1 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/McpAuthTool/McpAuthTool.ts
```

</details>

<details>
<summary>src/tools/MCPTool · 4 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/MCPTool/classifyForCollapse.ts
src/tools/MCPTool/MCPTool.ts
src/tools/MCPTool/prompt.ts
src/tools/MCPTool/UI.tsx
```

</details>

<details>
<summary>src/tools/NotebookEditTool · 4 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/NotebookEditTool/constants.ts
src/tools/NotebookEditTool/NotebookEditTool.ts
src/tools/NotebookEditTool/prompt.ts
src/tools/NotebookEditTool/UI.tsx
```

</details>

<details>
<summary>src/tools/PowerShellTool · 14 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/PowerShellTool/clmTypes.ts
src/tools/PowerShellTool/commandSemantics.ts
src/tools/PowerShellTool/commonParameters.ts
src/tools/PowerShellTool/destructiveCommandWarning.ts
src/tools/PowerShellTool/gitSafety.ts
src/tools/PowerShellTool/modeValidation.ts
src/tools/PowerShellTool/pathValidation.ts
src/tools/PowerShellTool/powershellPermissions.ts
src/tools/PowerShellTool/powershellSecurity.ts
src/tools/PowerShellTool/PowerShellTool.tsx
src/tools/PowerShellTool/prompt.ts
src/tools/PowerShellTool/readOnlyValidation.ts
src/tools/PowerShellTool/toolName.ts
src/tools/PowerShellTool/UI.tsx
```

</details>

<details>
<summary>src/tools/ReadMcpResourceTool · 3 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/ReadMcpResourceTool/prompt.ts
src/tools/ReadMcpResourceTool/ReadMcpResourceTool.ts
src/tools/ReadMcpResourceTool/UI.tsx
```

</details>

<details>
<summary>src/tools/RemoteTriggerTool · 3 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/RemoteTriggerTool/prompt.ts
src/tools/RemoteTriggerTool/RemoteTriggerTool.ts
src/tools/RemoteTriggerTool/UI.tsx
```

</details>

<details>
<summary>src/tools/REPLTool · 2 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/REPLTool/constants.ts
src/tools/REPLTool/primitiveTools.ts
```

</details>

<details>
<summary>src/tools/ScheduleCronTool · 5 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/ScheduleCronTool/CronCreateTool.ts
src/tools/ScheduleCronTool/CronDeleteTool.ts
src/tools/ScheduleCronTool/CronListTool.ts
src/tools/ScheduleCronTool/prompt.ts
src/tools/ScheduleCronTool/UI.tsx
```

</details>

<details>
<summary>src/tools/SendMessageTool · 4 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/SendMessageTool/constants.ts
src/tools/SendMessageTool/prompt.ts
src/tools/SendMessageTool/SendMessageTool.ts
src/tools/SendMessageTool/UI.tsx
```

</details>

<details>
<summary>src/tools/shared · 2 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/shared/gitOperationTracking.ts
src/tools/shared/spawnMultiAgent.ts
```

</details>

<details>
<summary>src/tools/SkillTool · 4 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/SkillTool/constants.ts
src/tools/SkillTool/prompt.ts
src/tools/SkillTool/SkillTool.ts
src/tools/SkillTool/UI.tsx
```

</details>

<details>
<summary>src/tools/SleepTool · 1 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/SleepTool/prompt.ts
```

</details>

<details>
<summary>src/tools/SyntheticOutputTool · 1 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/SyntheticOutputTool/SyntheticOutputTool.ts
```

</details>

<details>
<summary>src/tools/TaskCreateTool · 3 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/TaskCreateTool/constants.ts
src/tools/TaskCreateTool/prompt.ts
src/tools/TaskCreateTool/TaskCreateTool.ts
```

</details>

<details>
<summary>src/tools/TaskGetTool · 3 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/TaskGetTool/constants.ts
src/tools/TaskGetTool/prompt.ts
src/tools/TaskGetTool/TaskGetTool.ts
```

</details>

<details>
<summary>src/tools/TaskListTool · 3 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/TaskListTool/constants.ts
src/tools/TaskListTool/prompt.ts
src/tools/TaskListTool/TaskListTool.ts
```

</details>

<details>
<summary>src/tools/TaskOutputTool · 2 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/TaskOutputTool/constants.ts
src/tools/TaskOutputTool/TaskOutputTool.tsx
```

</details>

<details>
<summary>src/tools/TaskStopTool · 3 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/TaskStopTool/prompt.ts
src/tools/TaskStopTool/TaskStopTool.ts
src/tools/TaskStopTool/UI.tsx
```

</details>

<details>
<summary>src/tools/TaskUpdateTool · 3 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/TaskUpdateTool/constants.ts
src/tools/TaskUpdateTool/prompt.ts
src/tools/TaskUpdateTool/TaskUpdateTool.ts
```

</details>

<details>
<summary>src/tools/TeamCreateTool · 4 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/TeamCreateTool/constants.ts
src/tools/TeamCreateTool/prompt.ts
src/tools/TeamCreateTool/TeamCreateTool.ts
src/tools/TeamCreateTool/UI.tsx
```

</details>

<details>
<summary>src/tools/TeamDeleteTool · 4 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/TeamDeleteTool/constants.ts
src/tools/TeamDeleteTool/prompt.ts
src/tools/TeamDeleteTool/TeamDeleteTool.ts
src/tools/TeamDeleteTool/UI.tsx
```

</details>

<details>
<summary>src/tools/testing · 1 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/testing/TestingPermissionTool.tsx
```

</details>

<details>
<summary>src/tools/TodoWriteTool · 3 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/TodoWriteTool/constants.ts
src/tools/TodoWriteTool/prompt.ts
src/tools/TodoWriteTool/TodoWriteTool.ts
```

</details>

<details>
<summary>src/tools/ToolSearchTool · 3 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/ToolSearchTool/constants.ts
src/tools/ToolSearchTool/prompt.ts
src/tools/ToolSearchTool/ToolSearchTool.ts
```

</details>

<details>
<summary>src/tools/WebFetchTool · 5 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/WebFetchTool/preapproved.ts
src/tools/WebFetchTool/prompt.ts
src/tools/WebFetchTool/UI.tsx
src/tools/WebFetchTool/utils.ts
src/tools/WebFetchTool/WebFetchTool.ts
```

</details>

<details>
<summary>src/tools/WebSearchTool · 3 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/tools/WebSearchTool/prompt.ts
src/tools/WebSearchTool/UI.tsx
src/tools/WebSearchTool/WebSearchTool.ts
```

</details>

### `src/types/`

<details>
<summary>src/types 的直属文件 · 7 个文件</summary>

[运行时、请求和上下文](02-runtime-and-context.md)

```text
src/types/command.ts
src/types/hooks.ts
src/types/ids.ts
src/types/logs.ts
src/types/permissions.ts
src/types/plugin.ts
src/types/textInputTypes.ts
```

</details>

<details>
<summary>src/types/generated · 4 个文件</summary>

[运行时、请求和上下文](02-runtime-and-context.md)

```text
src/types/generated/events_mono/claude_code/v1/claude_code_internal_event.ts
src/types/generated/events_mono/common/v1/auth.ts
src/types/generated/events_mono/growthbook/v1/growthbook_experiment_event.ts
src/types/generated/google/protobuf/timestamp.ts
```

</details>

### `src/upstreamproxy/`

<details>
<summary>src/upstreamproxy 的直属文件 · 2 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/upstreamproxy/relay.ts
src/upstreamproxy/upstreamproxy.ts
```

</details>

### `src/utils/`

<details>
<summary>src/utils 直属 · 命令、扩展、计划与协作 · 29 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/utils/agentContext.ts
src/utils/agentId.ts
src/utils/agentSwarmsEnabled.ts
src/utils/argumentSubstitution.ts
src/utils/collapseHookSummaries.ts
src/utils/collapseTeammateShutdowns.ts
src/utils/directMemberMessage.ts
src/utils/embeddedTools.ts
src/utils/exampleCommands.ts
src/utils/forkedAgent.ts
src/utils/frontmatterParser.ts
src/utils/hooks.ts
src/utils/immediateCommand.ts
src/utils/inProcessTeammateHelpers.ts
src/utils/mailbox.ts
src/utils/markdownConfigLoader.ts
src/utils/mcpInstructionsDelta.ts
src/utils/mcpValidation.ts
src/utils/mcpWebSocketTransport.ts
src/utils/planModeV2.ts
src/utils/plans.ts
src/utils/slashCommandParsing.ts
src/utils/standaloneAgent.ts
src/utils/teamDiscovery.ts
src/utils/teammate.ts
src/utils/teammateContext.ts
src/utils/teammateMailbox.ts
src/utils/teamMemoryOps.ts
src/utils/workloadContext.ts
```

</details>

<details>
<summary>src/utils 直属 · 命令进程、任务和工具合同 · 37 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/utils/autoModeDenials.ts
src/utils/classifierApprovals.ts
src/utils/classifierApprovalsHook.ts
src/utils/collapseBackgroundBashNotifications.ts
src/utils/combinedAbortSignal.ts
src/utils/commandLifecycle.ts
src/utils/cron.ts
src/utils/cronJitterConfig.ts
src/utils/cronScheduler.ts
src/utils/cronTasks.ts
src/utils/cronTasksLock.ts
src/utils/execFileNoThrow.ts
src/utils/execFileNoThrowPortable.ts
src/utils/execSyncWrapper.ts
src/utils/findExecutable.ts
src/utils/genericProcessUtils.ts
src/utils/groupToolUses.ts
src/utils/idleTimeout.ts
src/utils/lockfile.ts
src/utils/process.ts
src/utils/promptShellExecution.ts
src/utils/semanticBoolean.ts
src/utils/semanticNumber.ts
src/utils/Shell.ts
src/utils/ShellCommand.ts
src/utils/shellConfig.ts
src/utils/signal.ts
src/utils/subprocessEnv.ts
src/utils/tasks.ts
src/utils/timeouts.ts
src/utils/tmuxSocket.ts
src/utils/toolErrors.ts
src/utils/toolPool.ts
src/utils/toolResultStorage.ts
src/utils/toolSchemaCache.ts
src/utils/toolSearch.ts
src/utils/which.ts
```

</details>

<details>
<summary>src/utils 直属 · 文件、检索与工作树 · 32 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/utils/codeIndexing.ts
src/utils/collapseReadSearch.ts
src/utils/detectRepository.ts
src/utils/diff.ts
src/utils/file.ts
src/utils/fileHistory.ts
src/utils/fileOperationAnalytics.ts
src/utils/fileRead.ts
src/utils/fileReadCache.ts
src/utils/fileStateCache.ts
src/utils/fsOperations.ts
src/utils/generatedFiles.ts
src/utils/getWorktreePaths.ts
src/utils/getWorktreePathsPortable.ts
src/utils/ghPrStatus.ts
src/utils/git.ts
src/utils/gitDiff.ts
src/utils/githubRepoPathMapping.ts
src/utils/gitSettings.ts
src/utils/glob.ts
src/utils/mcpOutputStorage.ts
src/utils/notebook.ts
src/utils/path.ts
src/utils/pdf.ts
src/utils/pdfUtils.ts
src/utils/readEditContext.ts
src/utils/readFileInRange.ts
src/utils/ripgrep.ts
src/utils/tempfile.ts
src/utils/windowsPaths.ts
src/utils/worktree.ts
src/utils/worktreeModeEnabled.ts
```

</details>

<details>
<summary>src/utils 直属 · 模型、上下文、会话与消息 · 52 个文件</summary>

[运行时、请求和上下文](02-runtime-and-context.md)

```text
src/utils/abortController.ts
src/utils/advisor.ts
src/utils/agenticSessionSearch.ts
src/utils/analyzeContext.ts
src/utils/api.ts
src/utils/apiPreconnect.ts
src/utils/attachments.ts
src/utils/betas.ts
src/utils/completionCache.ts
src/utils/concurrentSessions.ts
src/utils/contentArray.ts
src/utils/context.ts
src/utils/contextAnalysis.ts
src/utils/contextSuggestions.ts
src/utils/controlMessageCompat.ts
src/utils/conversationRecovery.ts
src/utils/crossProjectResume.ts
src/utils/effort.ts
src/utils/listSessionsImpl.ts
src/utils/memoryFileDetection.ts
src/utils/messagePredicates.ts
src/utils/messageQueueManager.ts
src/utils/messages.ts
src/utils/modelCost.ts
src/utils/promptCategory.ts
src/utils/queryContext.ts
src/utils/QueryGuard.ts
src/utils/queryHelpers.ts
src/utils/queryProfiler.ts
src/utils/queueProcessor.ts
src/utils/sdkEventQueue.ts
src/utils/sessionActivity.ts
src/utils/sessionEnvironment.ts
src/utils/sessionEnvVars.ts
src/utils/sessionFileAccessHooks.ts
src/utils/sessionRestore.ts
src/utils/sessionStart.ts
src/utils/sessionState.ts
src/utils/sessionStorage.ts
src/utils/sessionStoragePortable.ts
src/utils/sessionTitle.ts
src/utils/sessionUrl.ts
src/utils/sideQuery.ts
src/utils/sideQuestion.ts
src/utils/stream.ts
src/utils/streamJsonStdoutGuard.ts
src/utils/systemPrompt.ts
src/utils/systemPromptType.ts
src/utils/thinking.ts
src/utils/tokenBudget.ts
src/utils/tokens.ts
src/utils/transcriptSearch.ts
```

</details>

<details>
<summary>src/utils 直属 · 终端、输入、显示与宿主适配 · 52 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/utils/ansiToPng.ts
src/utils/ansiToSvg.ts
src/utils/appleTerminalBackup.ts
src/utils/asciicast.ts
src/utils/claudeCodeHints.ts
src/utils/claudeDesktop.ts
src/utils/cliHighlight.ts
src/utils/Cursor.ts
src/utils/desktopDeepLink.ts
src/utils/displayTags.ts
src/utils/earlyInput.ts
src/utils/editor.ts
src/utils/exportRenderer.tsx
src/utils/format.ts
src/utils/formatBriefTimestamp.ts
src/utils/fpsTracker.ts
src/utils/fullscreen.ts
src/utils/handlePromptSubmit.ts
src/utils/heatmap.ts
src/utils/highlightMatch.tsx
src/utils/horizontalScroll.ts
src/utils/hyperlink.ts
src/utils/ide.ts
src/utils/idePathConversion.ts
src/utils/imagePaste.ts
src/utils/imageResizer.ts
src/utils/imageStore.ts
src/utils/imageValidation.ts
src/utils/ink.ts
src/utils/intl.ts
src/utils/iTermBackup.ts
src/utils/jetbrains.ts
src/utils/keyboardShortcuts.ts
src/utils/logoV2Utils.ts
src/utils/markdown.ts
src/utils/modifiers.ts
src/utils/pasteStore.ts
src/utils/promptEditor.ts
src/utils/renderOptions.ts
src/utils/screenshotClipboard.ts
src/utils/sliceAnsi.ts
src/utils/staticRender.tsx
src/utils/status.tsx
src/utils/statusNoticeDefinitions.tsx
src/utils/statusNoticeHelpers.ts
src/utils/streamlinedTransform.ts
src/utils/systemTheme.ts
src/utils/terminal.ts
src/utils/terminalPanel.ts
src/utils/textHighlighting.ts
src/utils/theme.ts
src/utils/userPromptKeywords.ts
```

</details>

<details>
<summary>src/utils 直属 · 网络、配置、诊断与分发 · 61 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/utils/activityManager.ts
src/utils/auth.ts
src/utils/authFileDescriptor.ts
src/utils/authPortable.ts
src/utils/autoRunIssue.tsx
src/utils/autoUpdater.ts
src/utils/aws.ts
src/utils/awsAuthStatusManager.ts
src/utils/billing.ts
src/utils/binaryCheck.ts
src/utils/browser.ts
src/utils/caCerts.ts
src/utils/caCertsConfig.ts
src/utils/cliArgs.ts
src/utils/config.ts
src/utils/configConstants.ts
src/utils/crypto.ts
src/utils/debug.ts
src/utils/debugFilter.ts
src/utils/diagLogs.ts
src/utils/doctorContextWarnings.ts
src/utils/doctorDiagnostic.ts
src/utils/env.ts
src/utils/envDynamic.ts
src/utils/envUtils.ts
src/utils/envValidation.ts
src/utils/errorLogSink.ts
src/utils/errors.ts
src/utils/extraUsage.ts
src/utils/fastMode.ts
src/utils/fingerprint.ts
src/utils/headlessProfiler.ts
src/utils/heapDumpService.ts
src/utils/http.ts
src/utils/localInstaller.ts
src/utils/log.ts
src/utils/managedEnv.ts
src/utils/managedEnvConstants.ts
src/utils/mtls.ts
src/utils/peerAddress.ts
src/utils/platform.ts
src/utils/preflightChecks.tsx
src/utils/privacyLevel.ts
src/utils/profilerBase.ts
src/utils/proxy.ts
src/utils/releaseNotes.ts
src/utils/sanitization.ts
src/utils/semver.ts
src/utils/sessionIngressAuth.ts
src/utils/sinks.ts
src/utils/startupProfiler.ts
src/utils/stats.ts
src/utils/statsCache.ts
src/utils/systemDirectories.ts
src/utils/telemetryAttributes.ts
src/utils/teleport.tsx
src/utils/unaryLogging.ts
src/utils/user.ts
src/utils/userAgent.ts
src/utils/warningHandler.ts
src/utils/xdg.ts
```

</details>

<details>
<summary>src/utils 直属 · 通用数据、基础操作与共享适配 · 35 个文件</summary>

[运行时、请求和上下文](02-runtime-and-context.md)

```text
src/utils/array.ts
src/utils/attribution.ts
src/utils/backgroundHousekeeping.ts
src/utils/bufferedWriter.ts
src/utils/bundledMode.ts
src/utils/cachePaths.ts
src/utils/CircularBuffer.ts
src/utils/claudemd.ts
src/utils/cleanup.ts
src/utils/cleanupRegistry.ts
src/utils/commitAttribution.ts
src/utils/cwd.ts
src/utils/generators.ts
src/utils/gracefulShutdown.ts
src/utils/hash.ts
src/utils/json.ts
src/utils/jsonRead.ts
src/utils/lazySchema.ts
src/utils/memoize.ts
src/utils/objectGroupBy.ts
src/utils/sequential.ts
src/utils/set.ts
src/utils/sleep.ts
src/utils/slowOperations.ts
src/utils/stringUtils.ts
src/utils/taggedId.ts
src/utils/treeify.ts
src/utils/truncate.ts
src/utils/undercover.ts
src/utils/uuid.ts
src/utils/withResolvers.ts
src/utils/words.ts
src/utils/xml.ts
src/utils/yaml.ts
src/utils/zodToJsonSchema.ts
```

</details>

<details>
<summary>src/utils/background · 2 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/utils/background/remote/preconditions.ts
src/utils/background/remote/remoteSession.ts
```

</details>

<details>
<summary>src/utils/bash · 23 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/utils/bash/ast.ts
src/utils/bash/bashParser.ts
src/utils/bash/bashPipeCommand.ts
src/utils/bash/commands.ts
src/utils/bash/heredoc.ts
src/utils/bash/ParsedCommand.ts
src/utils/bash/parser.ts
src/utils/bash/prefix.ts
src/utils/bash/registry.ts
src/utils/bash/shellCompletion.ts
src/utils/bash/shellPrefix.ts
src/utils/bash/shellQuote.ts
src/utils/bash/shellQuoting.ts
src/utils/bash/ShellSnapshot.ts
src/utils/bash/specs/alias.ts
src/utils/bash/specs/index.ts
src/utils/bash/specs/nohup.ts
src/utils/bash/specs/pyright.ts
src/utils/bash/specs/sleep.ts
src/utils/bash/specs/srun.ts
src/utils/bash/specs/time.ts
src/utils/bash/specs/timeout.ts
src/utils/bash/treeSitterAnalysis.ts
```

</details>

<details>
<summary>src/utils/claudeInChrome · 7 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/utils/claudeInChrome/chromeNativeHost.ts
src/utils/claudeInChrome/common.ts
src/utils/claudeInChrome/mcpServer.ts
src/utils/claudeInChrome/prompt.ts
src/utils/claudeInChrome/setup.ts
src/utils/claudeInChrome/setupPortable.ts
src/utils/claudeInChrome/toolRendering.tsx
```

</details>

<details>
<summary>src/utils/computerUse · 15 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/utils/computerUse/appNames.ts
src/utils/computerUse/cleanup.ts
src/utils/computerUse/common.ts
src/utils/computerUse/computerUseLock.ts
src/utils/computerUse/drainRunLoop.ts
src/utils/computerUse/escHotkey.ts
src/utils/computerUse/executor.ts
src/utils/computerUse/gates.ts
src/utils/computerUse/hostAdapter.ts
src/utils/computerUse/inputLoader.ts
src/utils/computerUse/mcpServer.ts
src/utils/computerUse/setup.ts
src/utils/computerUse/swiftLoader.ts
src/utils/computerUse/toolRendering.tsx
src/utils/computerUse/wrapper.tsx
```

</details>

<details>
<summary>src/utils/deepLink · 6 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/utils/deepLink/banner.ts
src/utils/deepLink/parseDeepLink.ts
src/utils/deepLink/protocolHandler.ts
src/utils/deepLink/registerProtocol.ts
src/utils/deepLink/terminalLauncher.ts
src/utils/deepLink/terminalPreference.ts
```

</details>

<details>
<summary>src/utils/dxt · 2 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/utils/dxt/helpers.ts
src/utils/dxt/zip.ts
```

</details>

<details>
<summary>src/utils/filePersistence · 2 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/utils/filePersistence/filePersistence.ts
src/utils/filePersistence/outputsScanner.ts
```

</details>

<details>
<summary>src/utils/git · 3 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/utils/git/gitConfigParser.ts
src/utils/git/gitFilesystem.ts
src/utils/git/gitignore.ts
```

</details>

<details>
<summary>src/utils/github · 1 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/utils/github/ghAuthStatus.ts
```

</details>

<details>
<summary>src/utils/hooks · 17 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/utils/hooks/apiQueryHookHelper.ts
src/utils/hooks/AsyncHookRegistry.ts
src/utils/hooks/execAgentHook.ts
src/utils/hooks/execHttpHook.ts
src/utils/hooks/execPromptHook.ts
src/utils/hooks/fileChangedWatcher.ts
src/utils/hooks/hookEvents.ts
src/utils/hooks/hookHelpers.ts
src/utils/hooks/hooksConfigManager.ts
src/utils/hooks/hooksConfigSnapshot.ts
src/utils/hooks/hooksSettings.ts
src/utils/hooks/postSamplingHooks.ts
src/utils/hooks/registerFrontmatterHooks.ts
src/utils/hooks/registerSkillHooks.ts
src/utils/hooks/sessionHooks.ts
src/utils/hooks/skillImprovement.ts
src/utils/hooks/ssrfGuard.ts
```

</details>

<details>
<summary>src/utils/mcp · 2 个文件</summary>

[工具与执行](03-tools-and-execution.md) · [工作流与扩展](04-workflows-and-extensions.md)

```text
src/utils/mcp/dateTimeParser.ts
src/utils/mcp/elicitationValidation.ts
```

</details>

<details>
<summary>src/utils/memory · 2 个文件</summary>

[运行时、请求和上下文](02-runtime-and-context.md)

```text
src/utils/memory/types.ts
src/utils/memory/versions.ts
```

</details>

<details>
<summary>src/utils/messages · 2 个文件</summary>

[运行时、请求和上下文](02-runtime-and-context.md)

```text
src/utils/messages/mappers.ts
src/utils/messages/systemInit.ts
```

</details>

<details>
<summary>src/utils/model · 16 个文件</summary>

[运行时、请求和上下文](02-runtime-and-context.md)

```text
src/utils/model/agent.ts
src/utils/model/aliases.ts
src/utils/model/antModels.ts
src/utils/model/bedrock.ts
src/utils/model/check1mAccess.ts
src/utils/model/configs.ts
src/utils/model/contextWindowUpgradeCheck.ts
src/utils/model/deprecation.ts
src/utils/model/model.ts
src/utils/model/modelAllowlist.ts
src/utils/model/modelCapabilities.ts
src/utils/model/modelOptions.ts
src/utils/model/modelStrings.ts
src/utils/model/modelSupportOverrides.ts
src/utils/model/providers.ts
src/utils/model/validateModel.ts
```

</details>

<details>
<summary>src/utils/nativeInstaller · 5 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/utils/nativeInstaller/download.ts
src/utils/nativeInstaller/index.ts
src/utils/nativeInstaller/installer.ts
src/utils/nativeInstaller/packageManagers.ts
src/utils/nativeInstaller/pidLock.ts
```

</details>

<details>
<summary>src/utils/permissions · 24 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/utils/permissions/autoModeState.ts
src/utils/permissions/bashClassifier.ts
src/utils/permissions/bypassPermissionsKillswitch.ts
src/utils/permissions/classifierDecision.ts
src/utils/permissions/classifierShared.ts
src/utils/permissions/dangerousPatterns.ts
src/utils/permissions/denialTracking.ts
src/utils/permissions/filesystem.ts
src/utils/permissions/getNextPermissionMode.ts
src/utils/permissions/pathValidation.ts
src/utils/permissions/permissionExplainer.ts
src/utils/permissions/PermissionMode.ts
src/utils/permissions/PermissionPromptToolResultSchema.ts
src/utils/permissions/PermissionResult.ts
src/utils/permissions/PermissionRule.ts
src/utils/permissions/permissionRuleParser.ts
src/utils/permissions/permissions.ts
src/utils/permissions/permissionSetup.ts
src/utils/permissions/permissionsLoader.ts
src/utils/permissions/PermissionUpdate.ts
src/utils/permissions/PermissionUpdateSchema.ts
src/utils/permissions/shadowedRuleDetection.ts
src/utils/permissions/shellRuleMatching.ts
src/utils/permissions/yoloClassifier.ts
```

</details>

<details>
<summary>src/utils/plugins · 44 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/utils/plugins/addDirPluginSettings.ts
src/utils/plugins/cacheUtils.ts
src/utils/plugins/dependencyResolver.ts
src/utils/plugins/fetchTelemetry.ts
src/utils/plugins/gitAvailability.ts
src/utils/plugins/headlessPluginInstall.ts
src/utils/plugins/hintRecommendation.ts
src/utils/plugins/installCounts.ts
src/utils/plugins/installedPluginsManager.ts
src/utils/plugins/loadPluginAgents.ts
src/utils/plugins/loadPluginCommands.ts
src/utils/plugins/loadPluginHooks.ts
src/utils/plugins/loadPluginOutputStyles.ts
src/utils/plugins/lspPluginIntegration.ts
src/utils/plugins/lspRecommendation.ts
src/utils/plugins/managedPlugins.ts
src/utils/plugins/marketplaceHelpers.ts
src/utils/plugins/marketplaceManager.ts
src/utils/plugins/mcpbHandler.ts
src/utils/plugins/mcpPluginIntegration.ts
src/utils/plugins/officialMarketplace.ts
src/utils/plugins/officialMarketplaceGcs.ts
src/utils/plugins/officialMarketplaceStartupCheck.ts
src/utils/plugins/orphanedPluginFilter.ts
src/utils/plugins/parseMarketplaceInput.ts
src/utils/plugins/performStartupChecks.tsx
src/utils/plugins/pluginAutoupdate.ts
src/utils/plugins/pluginBlocklist.ts
src/utils/plugins/pluginDirectories.ts
src/utils/plugins/pluginFlagging.ts
src/utils/plugins/pluginIdentifier.ts
src/utils/plugins/pluginInstallationHelpers.ts
src/utils/plugins/pluginLoader.ts
src/utils/plugins/pluginOptionsStorage.ts
src/utils/plugins/pluginPolicy.ts
src/utils/plugins/pluginStartupCheck.ts
src/utils/plugins/pluginVersioning.ts
src/utils/plugins/reconciler.ts
src/utils/plugins/refresh.ts
src/utils/plugins/schemas.ts
src/utils/plugins/validatePlugin.ts
src/utils/plugins/walkPluginMarkdown.ts
src/utils/plugins/zipCache.ts
src/utils/plugins/zipCacheAdapters.ts
```

</details>

<details>
<summary>src/utils/powershell · 3 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/utils/powershell/dangerousCmdlets.ts
src/utils/powershell/parser.ts
src/utils/powershell/staticPrefix.ts
```

</details>

<details>
<summary>src/utils/processUserInput · 4 个文件</summary>

[运行时、请求和上下文](02-runtime-and-context.md) · [工作流与扩展](04-workflows-and-extensions.md)

```text
src/utils/processUserInput/processBashCommand.tsx
src/utils/processUserInput/processSlashCommand.tsx
src/utils/processUserInput/processTextPrompt.ts
src/utils/processUserInput/processUserInput.ts
```

</details>

<details>
<summary>src/utils/sandbox · 2 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/utils/sandbox/sandbox-adapter.ts
src/utils/sandbox/sandbox-ui-utils.ts
```

</details>

<details>
<summary>src/utils/secureStorage · 6 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/utils/secureStorage/fallbackStorage.ts
src/utils/secureStorage/index.ts
src/utils/secureStorage/keychainPrefetch.ts
src/utils/secureStorage/macOsKeychainHelpers.ts
src/utils/secureStorage/macOsKeychainStorage.ts
src/utils/secureStorage/plainTextStorage.ts
```

</details>

<details>
<summary>src/utils/settings · 19 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/utils/settings/allErrors.ts
src/utils/settings/applySettingsChange.ts
src/utils/settings/changeDetector.ts
src/utils/settings/constants.ts
src/utils/settings/internalWrites.ts
src/utils/settings/managedPath.ts
src/utils/settings/mdm/constants.ts
src/utils/settings/mdm/rawRead.ts
src/utils/settings/mdm/settings.ts
src/utils/settings/permissionValidation.ts
src/utils/settings/pluginOnlyPolicy.ts
src/utils/settings/schemaOutput.ts
src/utils/settings/settings.ts
src/utils/settings/settingsCache.ts
src/utils/settings/toolValidationConfig.ts
src/utils/settings/types.ts
src/utils/settings/validateEditTool.ts
src/utils/settings/validation.ts
src/utils/settings/validationTips.ts
```

</details>

<details>
<summary>src/utils/shell · 10 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/utils/shell/bashProvider.ts
src/utils/shell/outputLimits.ts
src/utils/shell/powershellDetection.ts
src/utils/shell/powershellProvider.ts
src/utils/shell/prefix.ts
src/utils/shell/readOnlyCommandValidation.ts
src/utils/shell/resolveDefaultShell.ts
src/utils/shell/shellProvider.ts
src/utils/shell/shellToolUtils.ts
src/utils/shell/specPrefix.ts
```

</details>

<details>
<summary>src/utils/skills · 1 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/utils/skills/skillChangeDetector.ts
```

</details>

<details>
<summary>src/utils/suggestions · 5 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/utils/suggestions/commandSuggestions.ts
src/utils/suggestions/directoryCompletion.ts
src/utils/suggestions/shellHistoryCompletion.ts
src/utils/suggestions/skillUsageTracking.ts
src/utils/suggestions/slackChannelSuggestions.ts
```

</details>

<details>
<summary>src/utils/swarm · 22 个文件</summary>

[工具与执行](03-tools-and-execution.md) · [工作流与扩展](04-workflows-and-extensions.md)

```text
src/utils/swarm/backends/detection.ts
src/utils/swarm/backends/InProcessBackend.ts
src/utils/swarm/backends/it2Setup.ts
src/utils/swarm/backends/ITermBackend.ts
src/utils/swarm/backends/PaneBackendExecutor.ts
src/utils/swarm/backends/registry.ts
src/utils/swarm/backends/teammateModeSnapshot.ts
src/utils/swarm/backends/TmuxBackend.ts
src/utils/swarm/backends/types.ts
src/utils/swarm/constants.ts
src/utils/swarm/inProcessRunner.ts
src/utils/swarm/It2SetupPrompt.tsx
src/utils/swarm/leaderPermissionBridge.ts
src/utils/swarm/permissionSync.ts
src/utils/swarm/reconnection.ts
src/utils/swarm/spawnInProcess.ts
src/utils/swarm/spawnUtils.ts
src/utils/swarm/teamHelpers.ts
src/utils/swarm/teammateInit.ts
src/utils/swarm/teammateLayoutManager.ts
src/utils/swarm/teammateModel.ts
src/utils/swarm/teammatePromptAddendum.ts
```

</details>

<details>
<summary>src/utils/task · 5 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/utils/task/diskOutput.ts
src/utils/task/framework.ts
src/utils/task/outputFormatting.ts
src/utils/task/sdkProgress.ts
src/utils/task/TaskOutput.ts
```

</details>

<details>
<summary>src/utils/telemetry · 9 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/utils/telemetry/betaSessionTracing.ts
src/utils/telemetry/bigqueryExporter.ts
src/utils/telemetry/events.ts
src/utils/telemetry/instrumentation.ts
src/utils/telemetry/logger.ts
src/utils/telemetry/perfettoTracing.ts
src/utils/telemetry/pluginTelemetry.ts
src/utils/telemetry/sessionTracing.ts
src/utils/telemetry/skillLoadedEvent.ts
```

</details>

<details>
<summary>src/utils/teleport · 4 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/utils/teleport/api.ts
src/utils/teleport/environments.ts
src/utils/teleport/environmentSelection.ts
src/utils/teleport/gitBundle.ts
```

</details>

<details>
<summary>src/utils/todo · 1 个文件</summary>

[工具与执行](03-tools-and-execution.md)

```text
src/utils/todo/types.ts
```

</details>

<details>
<summary>src/utils/ultraplan · 2 个文件</summary>

[工作流与扩展](04-workflows-and-extensions.md)

```text
src/utils/ultraplan/ccrSession.ts
src/utils/ultraplan/keyword.ts
```

</details>

### `src/vim/`

<details>
<summary>src/vim 的直属文件 · 5 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/vim/motions.ts
src/vim/operators.ts
src/vim/textObjects.ts
src/vim/transitions.ts
src/vim/types.ts
```

</details>

### `src/voice/`

<details>
<summary>src/voice 的直属文件 · 1 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
src/voice/voiceModeEnabled.ts
```

</details>

### 仓库外围与参考说明

<details>
<summary>docs · 快照说明与研究文章 · 20 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
docs/en/01-telemetry-and-privacy.md
docs/en/02-hidden-features-and-codenames.md
docs/en/03-undercover-mode.md
docs/en/04-remote-control-and-killswitches.md
docs/en/05-future-roadmap.md
docs/ja/01-テレメトリとプライバシー.md
docs/ja/02-隠し機能とコードネーム.md
docs/ja/03-アンダーカバーモード.md
docs/ja/04-リモート制御とキルスイッチ.md
docs/ja/05-今後のロードマップ.md
docs/ko/01-텔레메트리와-프라이버시.md
docs/ko/02-숨겨진-기능과-코드네임.md
docs/ko/03-언더커버-모드.md
docs/ko/04-원격-제어와-킬스위치.md
docs/ko/05-향후-로드맵.md
docs/zh/01-遥测与隐私分析.md
docs/zh/02-隐藏功能与模型代号.md
docs/zh/03-卧底模式分析.md
docs/zh/04-远程控制与紧急开关.md
docs/zh/05-未来路线图.md
```

</details>

<details>
<summary>scripts · 构建重建脚本 · 4 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
scripts/build.mjs
scripts/prepare-src.mjs
scripts/stub-modules.mjs
scripts/transform.mjs
```

</details>

<details>
<summary>stubs · 宏、全局类型与 Bun 重建占位 · 4 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
stubs/bun-bundle.ts
stubs/global.d.ts
stubs/macros.d.ts
stubs/macros.ts
```

</details>

<details>
<summary>tools · 根级工具兼容壳与常量 · 5 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
tools/OverflowTestTool/OverflowTestTool.js
tools/TerminalCaptureTool/prompt.js
tools/TungstenTool/TungstenTool.js
tools/VerifyPlanExecutionTool/constants.js
tools/WorkflowTool/constants.js
```

</details>

<details>
<summary>types · 根级兼容类型文本 · 1 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
types/connectorText.js
```

</details>

<details>
<summary>utils · 根级平台适配 · 3 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
utils/attributionHooks.js
utils/systemThemeWatcher.js
utils/udsClient.js
```

</details>

<details>
<summary>vendor · 原生模块加载与接口包装 · 4 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
vendor/audio-capture-src/index.ts
vendor/image-processor-src/index.ts
vendor/modifiers-napi-src/index.ts
vendor/url-handler-src/index.ts
```

</details>

<details>
<summary>仓库根文件 · 9 个文件</summary>

[终端、平台与分发](05-terminal-platform-and-distribution.md)

```text
.gitignore
package-lock.json
package.json
QUICKSTART.md
README.md
README_CN.md
README_JA.md
README_KR.md
tsconfig.json
```

</details>
