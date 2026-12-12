# 终端交互、平台服务与分发

[研究报告](../claude-code-comparative-analysis.md) · [源码模块索引](06-module-index.md)

本章的 Claude Code 路径相对于参考仓库 `2ca5dda`。用户通路依据入口和实现追踪，涉及外部服务、系统权限与原生模块的结论属于源码观察。

## 终端如何把长任务变成可操作的界面

交互入口建立 React/Ink 根节点和 REPL。用户输入经过历史、快捷键、命令解析和输入队列，形成待处理消息。REPL 持有查询生命周期、流式预览和取消请求。消息确认后更新持久化转录视图，另有工具、审批、任务和差异的专用组件。因此等待生成、等待人批准、等待后台作业和轮次结束可以面向用户呈现为不同状态。参见 `src/replLauncher.tsx`、`src/screens/REPL.tsx:865`、`src/screens/REPL.tsx:2661`、`src/screens/REPL.tsx:2855`。

| 模块 | 输入、输出与设计边界 | 关键源码 |
| --- | --- | --- |
| `screens`、`replLauncher.tsx`、`dialogLaunchers.tsx`、`interactiveHelpers.tsx`、`projectOnboardingState.ts` | 启动和恢复决定展示哪个视图，REPL 负责活跃会话和流事件，启动对话协调首次运行、设置与信任入口。输入预留发生在异步处理前，轮次结束清理需防止覆盖刚启动的新查询。 | `src/screens/REPL.tsx:914`、`:2855`、`:2922`，`src/dialogLaunchers.tsx`，`src/interactiveHelpers.tsx` |
| `components/PromptInput`、`components/messages`、`components/Spinner` | 将草稿、提示建议、工具运行和消息状态分别呈现。流式文本是临时显示，稳定消息用于后续阅读和会话历史。终态切换和长记录定位需要单独验收。 | `src/screens/REPL.tsx:1459`、`:2646`、`:4500`，`src/components/PromptInput/PromptInput.tsx` |
| `components/permissions`、`sandbox`、`TrustDialog`、`ManagedSettingsSecurityDialog` | 将工作区信任、风险提示和具体工具审批投影成不同对话框。审批组件承接运行时请求和用户回答，执行端仍负责检查是否可执行。 | `src/screens/REPL.tsx:2187`、`:2297`，`src/components/permissions` |
| `components/diff`、`StructuredDiff`、`HighlightedCode`、`shell` | 显示文件差异、语法高亮与终端作业。审阅依赖准确的文件、行号和工具返回，渲染截断不会替代执行或退出码证据。 | `src/components/diff`，`src/components/StructuredDiff`，`src/components/HighlightedCode` |
| `components/agents`、`tasks`、`teams`、`mcp`、`skills`、`memory`、`hooks` | 把各子系统的配置、进度和失败交给专门的面板。可采用类似职责边界，模型无需从 UI 文案推断连接或任务状态。 | `src/components/tasks`，`src/components/mcp`，`src/components/skills/SkillsMenu.tsx` |
| 其余组件族 | `CustomSelect`、`design-system`、`ui`、`wizard` 提供交互控件，`HelpV2`、`Settings`、`FeedbackSurvey`、`LspRecommendation` 提供发现、配置和反馈，`ClaudeCodeHint`、`DesktopUpsell`、`LogoV2`、`Passes`、`grove` 等属于产品呈现。 | `src/components`，详见[模块索引](06-module-index.md) |
| `hooks`、`hooks/notifs`、`hooks/toolPermission` | 负责流、队列、焦点、会话切换、IDE/MCP 联动、后台任务和通知等衔接。许多跨模块行为在 Hook 中接线，单看核心循环会遗漏这些产品路径。 | `src/hooks/useQueueProcessor.ts`，`src/hooks/useVirtualScroll.ts:121`，`src/hooks/toolPermission` |
| `keybindings`、`vim`、`history.ts` | 上下文快捷键、组合键、输入编辑和输入历史。快捷键支持用户覆盖、热更新和配置冲突提示，焦点归属和晚到按键仍需从输入到工具审批做端到端检查。 | `src/keybindings/KeybindingProviderSetup.tsx:35`、`:152`，`src/vim`，`src/history.ts` |

### Ink 渲染链

React reconciler 维护终端节点树，布局层计算位置和尺寸，渲染器将节点写入屏幕 cell 缓冲区，terminal 层按前后帧差异输出。字符、样式与超链接有独立池，屏幕损伤区域限制需要比较的 cell。滚动等场景可以复用上一帧区域。由此省下的工作在长记录里更有价值，也把宽字符、覆盖层、换行和缩放变成容易回归的边界。参见 `src/ink/reconciler.ts:187`、`src/ink/renderer.ts:31`、`src/ink/output.ts:217`、`src/ink/screen.ts:366`、`:1156`、`src/ink/log-update.ts:123`。

- `ink/layout` 负责布局接口和 Yoga 适配，`native-ts/yoga-layout` 提供相关执行实现，`ink/components` 提供布局、文本、输入与滚动等原语。
- `ink/events` 拆分终端、键盘、鼠标和焦点事件，`ink/termio` 处理 ANSI 输入解析与终端控制序列，`ink/hooks` 暴露视口、输入与焦点等状态。其余根文件实现测量、换行、选择、搜索标记、渲染批次和终端兼容
- 长列表的视口窗口化发生在 React 层。子项未测量时以估计高度占位，挂载可见范围及缓冲区域，滚轮等小幅更新无需每次令 React 重算。实际滚动位置仍由终端渲染器消费，所以布局范围、真实滚动和时间顺序都需要对齐。参见 `src/hooks/useVirtualScroll.ts:121`、`:220`、`:245`。

Nano 已有 OpenTUI、稳定的消息 ID、流式预览、工具折叠和审阅界面。适合对照的场景是固定长会话下的按键到首帧时间、缩放后的阅读锚点、流式预览转最终消息的连续性、中文宽字符和审批期间的焦点归属。用消息挂载时间、布局时间和网关首 token 分段定位瓶颈。当全量挂载占主要开销时，优先改消息列表。参见 Nano `src/ui/terminalTranscript.ts:153`、`src/ui/terminal.integration.test.ts:424`。

## 会话如何跨终端或跨进程

| 模块 | 设计与维护成本 | 关键源码 |
| --- | --- | --- |
| `bridge` 环境与进程生命周期 | 环境式路径管理工作轮询、容量、活动任务、子进程和结束清理。会话进程以结构化活动与权限请求汇报。明确结束顺序可以减少遗留进程、worktree 或未结算工作项。 | `src/bridge/bridgeMain.ts:141`、`:202`、`:1417`，`src/bridge/sessionRunner.ts:248` |
| `bridge` REPL 投影 | REPL 接线、消息与附件转换、权限请求、传输和待发送事件的刷新与远程通路隔离。快照也保留不经环境轮询的独立会话通路。切换入口或传输时，原会话标识、最新消息和待处理请求都要能对应。 | `src/bridge/initReplBridge.ts:110`，`src/bridge/remoteBridgeCore.ts:1`，`src/bridge/flushGate.ts` |
| `remote` | 远程会话适配消息并跟踪待审批的请求 ID。WebSocket 按关闭原因区分终止和暂时中断，使用有限重连。收到审批答复、取消或失联是独立事件。 | `src/remote/RemoteSessionManager.ts:95`、`:245`，`src/remote/SessionsWebSocket.ts:246` |
| `server` | direct-connect 会话创建、配置和 WebSocket 管理。客户端解析控制请求并按 ID 返回权限答复。可用独立远端夹具验证客户端答复是否对应正确请求。 | `src/server/createDirectConnectSession.ts:26`，`src/server/directConnectManager.ts:40`、`:81` |
| `assistant/sessionHistory.ts` | 使用同一会话标识获取最近事件，向更早翻页时使用最旧事件 ID 作为游标。它把远端 SDK 事件投影为有顺序的页面。设计需区分服务端暂时失败与确实没有更早的历史。 | `src/assistant/sessionHistory.ts:31`、`:43`、`:73`、`:81` |
| `upstreamproxy`、`utils/teleport`、`utils/deepLink` | 代理初始化、会话服务器连接、外部链接和迁移入口负责把不同宿主连接到会话。依赖原生设施、环境配置和服务端合同，复制面较大。 | `src/upstreamproxy/upstreamproxy.ts:79`，`src/upstreamproxy/relay.ts:155`，`src/utils/teleport`，`src/utils/deepLink` |

对 Nano 最直接的借鉴是 M4 结构化输出与连接生命周期。先让本地事件在重连、取消、问题待答、授权待批时仍有明确身份和终态。会话透传会把本地取消、审批、隐私与进程回收的职责延伸到第二客户端，适合另立用例验证收益。参见 [Nano M4 脚本入口](../nca-coding-agent-implementation-plan.md#m4--复用工作流增加输入与个性化)。

## 设置、诊断、产品辅助服务

| 模块 | 作用与取舍 | 关键源码 |
| --- | --- | --- |
| `utils/settings`、`services/remoteManagedSettings`、`services/settingsSync`、`services/policyLimits` | 文件解析、优先级合并与来源展示，另加托管配置下载、缓存与能力限制。多个配置来源增加了解释最终值的需要。网络失败回退和缓存刷新影响启动行为，工具授权另有执行时检查。 | `src/utils/settings/settings.ts:657`、`:830`，`src/services/remoteManagedSettings/index.ts:246`、`:514`，`src/services/settingsSync/index.ts:129`，`src/services/policyLimits/index.ts:510` |
| `services/oauth`、`utils/secureStorage` | 管理授权流程、到期刷新和凭据存储适配。存储回退提高兼容性，也改变凭据保护条件与诊断要求。 | `src/services/oauth/client.ts:107`、`:146`，`src/utils/secureStorage/index.ts:9`、`fallbackStorage.ts:7` |
| `services/analytics`、`utils/telemetry`、`internalLogging.ts`、`vcr.ts` | 事件 API 与上报出口分层，出口可采样、过滤字段或关闭特定通路。追踪、内部调试和本地场景记录各有调用路径。源码里的元数据标记约束填入的内容，数据暴露还取决于出口和配置。 | `src/services/analytics/index.ts:73`、`sink.ts:48`，`src/utils/telemetry/instrumentation.ts`，`src/services/vcr.ts` |
| `cost-tracker.ts`、`costHook.ts`、用量与限额模块 | 累计模型和工具相关消耗、展示限额状态，并支持限额模拟、状态文案和本地估计。估计值与网关实报应各自标注。 | `src/cost-tracker.ts`，`src/costHook.ts`，`src/services/tokenEstimation.ts`，`src/services/rateLimitMessages.ts` |
| `services/PromptSuggestion`、`utils/suggestions`、`services/tips` | 生成下一个输入建议、按场景抑制建议、安排提示展示。推测使用会话语境，可能引入充满信心却不符合用户意图的建议，界面可保持建议与已提交指令的差异。 | `src/services/PromptSuggestion/promptSuggestion.ts:107`、`:294`、`:354`，`src/services/tips/tipScheduler.ts` |
| `services/awaySummary.ts`、`services/AgentSummary`、`services/toolUseSummary`、`services/MagicDocs` | 为返回会话、委派任务和工具活动生成短摘要。MagicDocs 另有按标记跟踪和更新文档的实现。摘要适合帮助定位证据，自动文档需要范围、冲突和新鲜度治理。 | `src/services/awaySummary.ts`，`src/services/AgentSummary/agentSummary.ts`，`src/services/toolUseSummary/toolUseSummaryGenerator.ts`，`src/services/MagicDocs/magicDocs.ts:52`、`:217` |
| `voice`、`services/voice*.ts`、`buddy`、`moreright` | 语音输入探测设备与权限再接流式识别，Buddy 管理图像与交互呈现，`moreright` 可见的是兼容的 Hook 实现。评价代码质量时，将交互便利与实际通过的行为验证分开计量。 | `src/voice/voiceModeEnabled.ts:52`，`src/services/voice.ts:241`、`:335`，`src/buddy/companion.ts:16`，`src/moreright/useMoreRight.tsx:9` |
| `utils/claudeInChrome`、`utils/computerUse`、`utils/dxt` | 承担外部连接和宿主适配，部署与权限范围由各接入端决定。扩展的观察能力可能改善 UI 验证，依据具体用户用例衡量引入依赖的成本。 | `src/utils/claudeInChrome`，`src/utils/computerUse`，`src/utils/dxt` |

## 安装、构建和研究边界

参考快照包含安装器的下载、哈希验收、staging、多进程锁、版本保留与启动选择。发行保护与开发验证是两套需要同时具备的能力：下载完整并不证明 CLI 能用，CLI 源码测试通过也不能证明用户启动的是候选二进制。Nano 已有 Windows ZIP、Linux 包与 npm 安装验证，建议把真实安装入口纳入自开发题，并记录普通账户、升级来源和实际加载版本。参见 `src/utils/nativeInstaller/download.ts:151`、`:335`、`src/utils/nativeInstaller/installer.ts:74`、`:179`，Nano `docs/development.md:28`。

| 快照中的外层模块 | 研究时如何解释 |
| --- | --- |
| `scripts/prepare-src.mjs`、`transform.mjs`、`stub-modules.mjs`、`build.mjs` | 属于参考仓库的重建工具链。`prepare-src` 可改写源码，构建脚本会转换 Bun 特性并在复制树中补占位。保留原快照供比较，依据源文件与调用点核对能力。参见 `scripts/prepare-src.mjs:73`、`scripts/build.mjs:86`、`:131`。 |
| `stubs`、`vendor` | 前者提供宏、全局类型和关闭 feature 的重建占位。后者是音频、图像、修饰键和 URL 事件的接口或加载包装，个别能力依赖外部原生模块。参见 `stubs/bun-bundle.ts:1`、`vendor/audio-capture-src/index.ts:74`、`vendor/image-processor-src/index.ts:30`。 |
| 根级 `tools`、`types`、`utils` | 小型外层补充文件。工具常量、类型文本和平台辅助可说明接口名及原设计。仅有接口的条目在索引中按兼容壳记录。逐项文件见[模块索引](06-module-index.md)。 |
| 项目说明、依赖和类型配置 | `README*` 和 `QUICKSTART.md` 说明提取范围和缺失模块，`docs` 是研究仓库说明，`package*.json` 与 `tsconfig.json` 对应重建环境。该提交未见常规 `*.test.*`、`*.spec.*` 文件或 CI workflow 路径。此结果只评价当前参考快照的验证条件。 |

## 小结

最有价值的交互能力是把执行、审批、验证和恢复的不同状态如实显示，让用户及时纠偏。最有价值的平台能力是让同一会话有稳定身份和可核对的事件，使不同入口能共用运行时。重建终端、引入远程桥接或托管策略都涉及更大的部署和维护面，收益适合由实际的长会话数据或跨客户端需求来证明。
