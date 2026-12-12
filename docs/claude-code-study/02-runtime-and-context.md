# 02 请求、会话、模型与上下文

[研究报告](../claude-code-comparative-analysis.md) · [源码模块索引](06-module-index.md)

Claude Code 的主循环把工作区事实、适用规则、已发生的操作和新反馈分阶段交给模型。稳定提示负责长时间有效的编码约定，工具和附件承担具体路径与现场状态。会话日志再为压缩、恢复和复核提供原始证据。这套设计在同一模型下也有可能改善代码质量，尤其是减少凭空假设、重复探索和对项目现状的误判。能否提高通过率需要用固定模型和任务实际对照。

本章位置基于 `claude-code-source-code@2ca5dda`。表中以 Nano 开头的位置基于 `nano-cli-agent@675c150`。参考仓库是 `2.1.88` 提取快照，本章追踪可见调用和数据流。运行时开关、首方能力、缺失模块与服务端执行效果按各处证据标识。

## 一次任务经过哪些层

| 阶段 | 实现 | 对质量的影响 |
| --- | --- | --- |
| 进程启动 | `entrypoints/cli.tsx` 先走版本等快路径，普通场景再动态载入 `main.tsx`。`entrypoints/init.ts` 初始化可信配置、关闭清理和网络。`setup.ts` 继续建立工作目录、监听和可用能力。`main.tsx` 汇合设置迁移、权限模式和交互或 `-p` 分发。`src/entrypoints/cli.tsx:35`、`src/entrypoints/cli.tsx:292`、`src/entrypoints/init.ts:57`、`src/setup.ts:172`、`src/main.tsx:325`、`src/main.tsx:2824` | 启动时建立可用能力和工作区边界，后续请求能据此明确哪些工具、路径和模式实际生效。快路径和延迟导入主要改善启动成本。 |
| 接收轮次 | REPL 获取最新的工具、MCP 客户端和模式，构造提示和上下文后调用共享 `query()`。打印模式经 `runHeadless`、`StructuredIO` 和 `QueryEngine` 进入同一循环。SDK 入口可以追加或替换系统提示，因而调用者可能主动改变默认编码指导。`src/screens/REPL.tsx:2768`、`src/cli/print.ts:455`、`src/cli/print.ts:976`、`src/QueryEngine.ts:284`、`src/QueryEngine.ts:321`、`src/QueryEngine.ts:675` | TUI 交互和脚本可以共享核心行为。SDK 自定义提示、工具及授权方式需要分别回归，避免同一个需求在不同入口得到不一致的结果。 |
| 准备模型输入 | `query()` 对原对话形成供当前请求使用的消息视图，先预算工具结果，再进入压缩与系统上下文拼装。网关层进一步归一消息、生成工具 schema，并处理模型支持的缓存、推理和响应选项。`src/query.ts:365`、`src/query.ts:449`、`src/query.ts:660`、`src/services/api/claude.ts:1237`、`src/services/api/claude.ts:1266`、`src/services/api/claude.ts:1700` | 模型看到的是当前可用信息。可以从特定上下文或工具定义的缺席追查决策偏差。 |
| 工具与续轮 | `query()` 消费异步流，区分正文、工具调用、工具结果、取消和错误。符合条件时在流式阶段排入工具，其余调用走分批执行。工具结果、提醒和失败原因反馈给下一次请求。`src/query.ts:551`、`src/query.ts:827`、`src/query.ts:984`、`src/query.ts:1378`、`src/query.ts:1585` | 把模型选择的动作变为可查证的观察。输出截断、工具尚未完成和正常结束各有不同的状态，减少模型过早宣布完成。 |
| 收尾与恢复 | SDK 层为用户输入和后续消息分阶段写 transcript，续接层重建消息链和工作树信息。长历史从压缩边界和保留段恢复，工具结果按调用 ID 归属。`src/QueryEngine.ts:437`、`src/QueryEngine.ts:707`、`src/utils/sessionStorage.ts:1408`、`src/utils/sessionStorage.ts:2069`、`src/utils/sessionStorage.ts:2118`、`src/utils/sessionRestore.ts:409` | 用户、模型和自动化调用方能在下一轮知道已做到哪里。续接后的实际文件和工具状态仍要由本地证据确认。 |

## 请求内容怎样影响写出来的代码

### 稳定编码指导与按需事实

- `getSystemPrompt()` 根据工具清单、输出样式和环境组装各段。默认编码指导要求先读目标代码、按需求控制改动范围、优先采用现有代码并根据错误定位原因。专用读、写、搜索工具在可用时有对应的使用指导。先完成实际验证并据实报告的部分措辞受 `USER_TYPE` 条件限制。Nano 可独立编写更短的质量约定，并让明确的仓库约定覆盖通用偏好。例如当前仓库由 `AGENTS.md` 明确要求中文 JSDoc。`src/constants/prompts.ts:199`、`src/constants/prompts.ts:230`、`src/constants/prompts.ts:269`、`src/constants/prompts.ts:444`、`src/constants/prompts.ts:560`。Nano `src/agent/system/prompt.ts:9`、`AGENTS.md:5`。
- 环境段携带 cwd、平台、shell 和模型等信息。Git 片段是启动时的有界状态快照，源码明确提示会随工作进度过时。分支、并行编辑或补丁状态影响决策时，以最新读取得到的事实为准。`src/constants/prompts.ts:606`、`src/context.ts:59`、`src/context.ts:84`、`src/context.ts:96`。
- `getUserContext()` 收集授权范围内的 `CLAUDE.md` 与日期，经 `prependUserContext()` 形成带来源说明的合成上下文消息。工作区规则、外部工具输出与框架自己的策略层有各自的来源，模型能看到来源提示，权限仍由本地执行层校验。路径规则可以随对相关目录或文件的读取触发。`src/context.ts:155`、`src/utils/api.ts:437`、`src/utils/api.ts:449`、`src/utils/claudemd.ts:697`、`src/utils/claudemd.ts:1249`、`src/utils/attachments.ts:2163`。
- `systemPromptSections.ts` 对可缓存的段做命名管理，同时保留显式重新计算入口。`prompts.ts` 将与会话和可用工具有关的提醒放在动态区域。`promptCacheBreakDetection.ts` 还分别标记工具定义、缓存作用域或 TTL 的变化。分层先解决相关性和稳定性，缓存诊断则用于衡量成本与延迟。Nano 应按网关是否报告分别记录缓存用量，缺失值保留为空。`src/constants/systemPromptSections.ts:20`、`src/constants/systemPromptSections.ts:43`、`src/constants/prompts.ts:352`、`src/constants/prompts.ts:560`、`src/services/api/promptCacheBreakDetection.ts:247`、`src/services/api/promptCacheBreakDetection.ts:276`。
- `outputStyles/` 从配置源加载自定义输出风格，默认样式由 `constants/outputStyles.ts` 管理。样式有是否继续保留默认编码指导的选项，某些样式会改变 Agent 的职责或人机协作方式。Nano 设计自定义 Prompt 时，应让用户能看清它换掉了哪段提示，尤其要区分表现样式、项目规则和执行权限。`src/outputStyles/loadOutputStylesDir.ts:26`、`src/constants/outputStyles.ts:11`、`src/constants/outputStyles.ts:137`、`src/constants/prompts.ts:560`。

### 提醒由事实或状态触发

| 触发点 | 给模型的反馈 | 迁移要点 |
| --- | --- | --- |
| Plan 与实施切换 | 进入、持续与退出计划模式会改变用于后续请求的附件，计划提示建议引用可复用的实现和验证方法。短计划试验对同一阶段提示有四种候选写法。`src/utils/attachments.ts:1138`、`src/utils/attachments.ts:1232`、`src/utils/messages.ts:3156`、`src/utils/messages.ts:3235`、`src/utils/planModeV2.ts:64` | 在 Nano 已有 Plan 基础上为跨文件任务保存影响入口、复用位置和验收命令。以最终修复和总请求量验收，用计划长度定位成本来源。 |
| 文件在已读后变化 | `getChangedFiles()` 检查已完整读过的文件和读权限，命中变化后重读该文件并只附变化片段。此路径跳过分页读状态，依赖 mtime 初筛，也需要处理编辑器原子保存。`src/utils/attachments.ts:2063`、`src/utils/attachments.ts:2145`、`src/utils/messages.ts:3541` | Nano 已有文件身份和内容摘要。先在补丁冲突或显式刷新时返回相关片段和原始证据链接，限制扫描量并尊重用户后续更改。 |
| 编辑后产生 IDE 或 LSP 诊断 | 编辑前记录诊断基线，落盘后通知 LSP 和 IDE，再把新增诊断去重、限长并作为附件回送。`src/tools/FileEditTool/FileEditTool.ts:425`、`src/tools/FileEditTool/FileEditTool.ts:493`、`src/services/diagnosticTracking.ts:135`、`src/services/diagnosticTracking.ts:266`、`src/services/lsp/LSPDiagnosticRegistry.ts:42`、`src/utils/attachments.ts:2864`、`src/utils/messages.ts:3812` | 从现有显式验证命令提取文件、行列、诊断码和严重程度，并保存完整输出作为收据。夹具应区分旧错误和改动新增的错误，避免引导 Agent 修复无关代码。 |
| 即将结束 | `query/stopHooks.ts` 的完成前检查可以返回阻断结果并反馈到下一轮。独立验证代理的源码要求可重复的运行证据，主提示强制调用则受编译与内部实验开关控制。`src/query.ts:1267`、`src/query/stopHooks.ts:180`、`src/tools/AgentTool/built-in/verificationAgent.ts:27`、`src/constants/prompts.ts:390` | 先用真实入口检查和退出码明确 Nano 用户需求的完成状态。确认常见遗漏后，把相应的项目验收配置成明确启用的预设。 |

### 推理、模型路由和预算是可分离的变量

`services/api/client.ts` 组装不同网关客户端，`utils/model/` 负责模型别名、配置、能力、允许范围以及可用窗口。`utils/effort.ts` 与 `utils/thinking.ts` 根据模型能力解析推理选项。`services/api/claude.ts` 在支持时发送 adaptive thinking 或显式推理预算，另行应用 effort。它还根据部署形态处理协议字段、流式传输和缓存。Nano 已能在各 profile 配置推理档，可以在相同推理档下比较不同提示、工具反馈和诊断的价值。`src/services/api/client.ts:67`、`src/utils/model/model.ts`、`src/utils/model/modelCapabilities.ts`、`src/utils/effort.ts`、`src/utils/thinking.ts:90`、`src/services/api/claude.ts:437`、`src/services/api/claude.ts:1590`。Nano `src/agent/profiles.ts:199`。

`Advisor` 展示了不同于常规提问和事后验收的一种路由。主模型在完成初步探索后、决定方案前或多次尝试未收敛时，可以调用首方服务端工具咨询另一个兼容模型。可见实现默认关闭，是否开放依赖运行配置。会话转交能减少审查者重新探索的成本，也让它继承主模型先入为主的解释，提高了隐私和费用负担。Nano 若试验咨询，可向已有 profile 只传明确分歧、任务约束和已验证事实，把事后基于代码和实际运行的验收独立进行。`src/utils/advisor.ts:60`、`src/utils/advisor.ts:130`、`src/services/api/claude.ts:1386`。

`withRetry.ts` 将错误和来源纳入退避与恢复决策，例如让部分非前台请求在过载时尽早结束。`query.ts` 另有输出截断、上下文超限和预算续轮的状态处理。`query/tokenBudget.ts` 是可见的 token 续轮判定，和产品请求上限、流实际重试次数分别统计。Nano 应先把重试纳入真实尝试计数，明确已产生输出和工具结果后的轮次状态，再看是否有必要做有界缩减重试。`src/services/api/withRetry.ts:316`、`src/services/api/withRetry.ts:389`、`src/services/api/withRetry.ts:530`、`src/query.ts:1067`、`src/query.ts:1185`、`src/query/tokenBudget.ts:13`。Nano `src/agent/runAgent.ts:215`。

## 压缩、会话与长期记忆

### 多级压缩保护哪些信息

1. 工具结果用预算处理与可回查原文减小体积。微压缩还可以处理旧工具结果，时间型、服务端编辑型和供应商 Beta 能力分别有条件。保留工具调用和结果的配对，比保留每条输出正文更重要。`src/query.ts:365`、`src/utils/toolResultStorage.ts:135`、`src/services/compact/microCompact.ts:253`、`src/services/compact/apiMicrocompact.ts:64`、`src/services/compact/grouping.ts:22`、`src/utils/messages.ts:5119`。
2. 自动压缩按模型窗口预留输出与压缩空间，连续失败后有熔断，并可优先使用已有会话摘要。摘要为空、边界不可靠或不符合其他条件时走独立摘要。保留最近对话时校验 API 消息结构，避免工具结果脱离调用。`src/services/compact/autoCompact.ts:33`、`src/services/compact/autoCompact.ts:241`、`src/services/compact/sessionMemoryCompact.ts:232`、`src/services/compact/sessionMemoryCompact.ts:514`。
3. 会话摘要将压缩边界、摘要、保留消息、附件与 Hook 结果按顺序拼合。保留段有恢复重连信息，必要的近期文件、已用 Skill 和工具发现状态可以带回。摘要后清理缓存与一次性状态，减少把前后两份上下文同时计入。`src/services/compact/compact.ts:299`、`src/services/compact/compact.ts:349`、`src/services/compact/compact.ts:596`、`src/services/compact/postCompactCleanup.ts:31`。
4. 可见 `query.ts` 引用了 `reactiveCompact`、`contextCollapse` 和 `query/transitions` 等内容。参考快照缺失若干相应实现，`CACHED_MICROCOMPACT` 也依赖门控导入。表述这些能力时，以可见的进入条件、回退和边界为依据。`src/query.ts:15`、`src/query.ts:104`、`src/query.ts:1119`、`src/services/compact/microCompact.ts:52`、`README_CN.md:54`。

在 Nano，`ContextWindow` 已经维护每步预算、摘要 checkpoint 和原始工具记录回查。可以先测“短预览先行”能否降低摘要频率和累计 token。关键夹具应跨两次压缩和一次恢复，确保用户验收要求、适用项目规则、最近文件改动、失败的真实退出码和工具原文引用仍可定位。过时证据附版本或状态，禁止复用失效的行号来决定新一轮补丁。Nano `src/agent/context/contextWindow.ts:461`、`src/agent/context/contextWindow.test.ts`、`src/agent/sessions/recovery.ts:196`。

### 几类记忆用途各异

| 记录 | 范围与形成方式 | 成本与失败模式 |
| --- | --- | --- |
| Transcript | `sessionStorage` 逐步写会话链、文件修改快照、压缩边界和会话元数据。`sessionStoragePortable` 支持只读头尾的会话列表和按边界读取长文件。`sessionRestore` 恢复消息、agent、工作树和视图所需信息。`src/utils/sessionStorage.ts:1408`、`src/utils/sessionStorage.ts:2069`、`src/utils/sessionStoragePortable.ts:256`、`src/utils/sessionStoragePortable.ts:717`、`src/utils/sessionRestore.ts:332` | 长日志必须处理并行结果、旧进度记录、截断与边界重连。保留会话可追溯性需要限制内部日志转为对外协议或模型输入的范围。 |
| `SessionMemory` | Setup 注册 Hook，满足 token 增量和工具调用等条件时为当前会话更新摘要，摘要及最后覆盖消息位置可用于后续压缩。`src/setup.ts:294`、`src/services/SessionMemory/sessionMemory.ts:134`、`src/services/SessionMemory/sessionMemory.ts:357`、`src/services/SessionMemory/sessionMemoryUtils.ts:58` | 异步写入有同步等待与内容有效性问题。仅凭摘要很难确认命令确实完成，续接仍依赖原记录。 |
| 项目级 Auto Memory | `memdir` 维护有限大小的 `MEMORY.md` 索引、路径、类型和时间信息。相关性分支用一次短 Sonnet 请求筛选标题和描述，从候选文件名映射回本地路径和时间戳。加载前排除已呈现和已读的条目，至多附五条，每条正文有行数及字节上限。`extractMemories` 则可在轮末用 fork 提炼增量事实，规避与主会话重复写入，写权限限于指定记忆目录。`src/memdir/memdir.ts:34`、`src/memdir/paths.ts:223`、`src/memdir/memoryScan.ts:35`、`src/memdir/memoryAge.ts:29`、`src/memdir/findRelevantMemories.ts:39`、`src/utils/attachments.ts:2215`、`src/utils/attachments.ts:2291`、`src/services/extractMemories/extractMemories.ts:171`、`src/services/extractMemories/extractMemories.ts:327` | 记忆可能来自未验证结论，内容也会老化。过时的文件行号会让错误判断显得权威。Nano 先考虑允许用户审查的少量记录，要求出处、最近验证时间和失效条件。 |
| `autoDream` 与 Team Memory | `autoDream` 是带时间或会话条件、互斥和写入限制的异步整理分支。Team Memory 还有共享路径、类型、秘密检测、文件变更监听和按内容增量同步。`src/services/autoDream/config.ts:13`、`src/services/autoDream/autoDream.ts:122`、`src/services/autoDream/consolidationLock.ts:40`、`src/memdir/teamMemPaths.ts`、`src/services/teamMemorySync/index.ts:762`、`src/services/teamMemorySync/index.ts:889`、`src/services/teamMemorySync/watcher.ts:57` | 并行整理、远端冲突、覆盖旧事实和误同步带来运维与授权成本。快照中的编译与运行门控会影响实际可用性。对 Nano 的质量实验，保留本地、可追溯的事实即可验证记忆本身的收益。 |

## 案例推演 · 修复 CLI 遇到无效路径时的退出码

假设工程中有启动入口、路径处理和 CLI 集成测试，用户要求无效路径稳定返回非零退出码，同时保持合法输入兼容。以下是按源码结构推演的工作流。

1. **先收集当前任务的事实。** 组装层提供 cwd、平台、可用工具和项目约定。Agent 用专用搜索找出命令分发、路径处理和相邻的错误测试。读取目标文件后，若目录规则适用，再把规则及其来源插入下一步。若请求明确，直接依据已有模式制作小范围补丁。`src/screens/REPL.tsx:2768`、`src/constants/prompts.ts:269`、`src/utils/attachments.ts:2163`。
2. **用工具证据纠正实现。** 修改前确定错误在哪一层变成退出码，编辑工具对读后变化给出重新读取条件。编辑后，新增类型错误可以作为短诊断反馈。真实入口运行验证无效路径的退出码和 stderr，同时测试一个合法路径仍可成功。已有测试通过意味着保留了部分行为，独立的 CLI 调用补上进程边界证据。`src/tools/FileEditTool/FileEditTool.ts:275`、`src/services/diagnosticTracking.ts:266`、`src/tools/AgentTool/built-in/verificationAgent.ts:31`。
3. **把完成依据和可恢复状态带出轮次。** 最终结论引用实际命令、退出码和对应的合法、无效样例。若流在补丁之后、最终答复前断开，恢复依据应当保留变更与已获得的工具结果，再检查仍待核实的部分。Nano 改造可在当前项目的 `runAgent`、`SessionRuntime` 和审阅收据上完成。`src/QueryEngine.ts:707`、`src/utils/sessionStorage.ts:2118`。Nano `src/agent/sessions/runtime.ts:698`、`src/agent/sessions/review.ts:256`。

## 其余模块定位

| 模块组 | 可见职责及与本章的关系 |
| --- | --- |
| 根目录运行时辅助 | `src/setup.ts`、`src/projectOnboardingState.ts`、`src/dialogLaunchers.tsx`、`src/interactiveHelpers.tsx`、`src/replLauncher.tsx` 与 `src/ink.ts` 负责首启、会话入口和 UI 接线。`src/commands.ts` 聚合命令，`src/tools.ts` 聚合工具，`src/Tool.ts` 声明工具约定。`src/history.ts` 是输入历史及粘贴引用，`src/cost-tracker.ts` 和 `src/costHook.ts` 汇总并呈现会话用量。`src/Task.ts` 与 `src/tasks.ts` 定义和注册运行任务。 |
| 入口、CLI 和协议 | `src/entrypoints/mcp.ts`、`sandboxTypes.ts` 与 `agentSdkTypes.ts` 是入口适配或类型表面。`src/entrypoints/sdk/` 的 `coreSchemas`、`coreTypes`、`controlSchemas` 覆盖消息与控制协议。`src/cli/handlers/` 下的 `agents`、`auth`、`autoMode`、`mcp`、`plugins`、`util` 服务命令分发，`print`、`structuredIO`、`remoteIO`、`ndjsonSafeStringify`、`exit`、`update` 服务进程入口。`src/cli/transports/` 的 SSE、WebSocket、Hybrid、CCR、批量事件与 Worker 状态上传模块提供承载。`src/cli/structuredIO.ts:135` 处理响应配对和队列，`src/utils/streamJsonStdoutGuard.ts:49` 保护机器可读 stdout。 |
| 进程和 UI 状态 | `src/bootstrap/state.ts:457` 原子切换会话 ID 和项目目录。`src/state/` 由 `store`、`AppStateStore`、`AppState`、`onChangeAppState`、`selectors` 和 `teammateViewHelpers` 提供应用状态、React 订阅和变更副作用。`src/context/` 里的 `voice`、`stats`、`QueuedMessageContext`、`promptOverlayContext`、`overlayContext`、`notifications`、`modalContext`、`mailbox`、`fpsMetrics` 是视图上下文。模型输入组装见根级 `src/context.ts` 和 `src/utils/queryContext.ts`。 |
| Agent 循环与编排 | `src/query/` 可见 `config`、`deps`、`tokenBudget`、`stopHooks`，管理请求配置、外部依赖、预算与收尾。`src/coordinator/coordinatorMode.ts:36` 在条件许可时将主会话切为编排职责，也配套恢复模式。该路径增加委派与共享状态成本，适合在 Nano 获得独立审查收益后再评估。 |
| 常量、Schema、迁移 | `src/constants/` 集中 `prompts`、`systemPromptSections`、`system`、`outputStyles`、`messages`、`xml`、`tools`、`toolLimits`、`apiLimits`、`betas`、`errorIds`。`common`、`files`、`keys`、`figures`、`spinnerVerbs`、`turnCompletionVerbs`、`oauth`、`product`、`github-app` 和相关安全约定支撑各入口。`src/schemas/hooks.ts` 与 `src/types/` 定义命令、权限、Hook、插件、输入、日志、标识符和生成的协议类型。`src/migrations/` 在入口迁移更新设置、权限确认、项目 MCP、旧模型与远端会话启动字段，另有模型默认档和自动模式的配置重置。`src/main.tsx:325`。 |
| API 与用量 | `src/services/api/` 的 `claude`、`client`、`withRetry`、`errorUtils`、`errors`、`bootstrap`、`dumpPrompts`、`promptCacheBreakDetection`、`logging`、`emptyUsage`、`usage`、`firstTokenDate` 直接支持请求、错误与用量。`filesApi`、`sessionIngress`、`adminRequests`、`grove`、`metricsOptOut`、`overageCreditGrant`、`referral`、`ultrareviewQuota` 支持产品服务能力。 |
| 压缩与上下文分析 | `src/services/compact/` 除主流程、微压缩、API 微压缩、会话摘要压缩和消息分组，还有 `prompt`、`postCompactCleanup`、`timeBasedMCConfig`、`compactWarningState`、`compactWarningHook`。`src/utils/analyzeContext.ts`、`contextAnalysis.ts`、`contextSuggestions.ts` 可用于解释开销类别。`src/utils/messages.ts`、`api.ts`、`attachments.ts`、`plans.ts`、`planModeV2.ts` 与 `sideQuestion.ts` 支持消息变换、计划和旁路提问。 |
| 会话和记忆辅助 | `src/utils/` 下的 `sessionEnvironment`、`sessionEnvVars`、`sessionStart`、`sessionState`、`sessionActivity`、`sessionTitle`、`sessionRestore`、`sessionStorage`、`sessionStoragePortable`、`sessionFileAccessHooks`、`sessionIngressAuth` 和 `sessionUrl` 负责会话配置与生命周期，`listSessionsImpl`、`agenticSessionSearch`、`concurrentSessions` 支持定位或切换。`src/memdir/` 的 `memdir`、`paths`、`memoryTypes`、`memoryScan`、`memoryAge`、`findRelevantMemories`、`teamMemPaths`、`teamMemPrompts` 整理、筛选并限定项目记忆的注入。`src/services/SessionMemory/` 的 `prompts`、`sessionMemory`、`sessionMemoryUtils` 实现会话内摘要，`src/services/extractMemories/` 的提示与执行实现项目记忆提炼。`src/services/autoDream/` 的 `autoDream`、`config`、`consolidationLock`、`consolidationPrompt` 进行长周期整理，Team Memory 的 `index`、`types`、`watcher`、`secretScanner`、`teamMemSecretGuard` 支持共享。 |

## Nano 可独立验证的改造

1. **先实验一条短编码质量约定。** 固定 checkout、任务提示、网关、模型与推理档，比较现有提示与新增的先读目标及相邻测试、复用现有模式、按入口验证三项要求。以行为验收和人工评审评定成功，记录无关 diff、回归、请求次数和成本。
2. **把新增诊断和真实验证结果送回 Agent。** 先支持项目已有的验证命令，输出结构化退出码、诊断位置及原文引用。检查修复之后重新运行对应入口，区分历史失败和改动引入的问题。挑战夹具覆盖无效输入、并发读写或跨重启，并记录用户参与次数。
3. **为请求组装实现轻量对照与可观测性。** 复用 Nano 的 `runAgent` 与 `ContextWindow`，先用回环网关记录当前系统段、规则来源、工具定义及结果配对的结构和大小，验证分层指令与摘要恢复不会遗漏关键事实。真实模型试验再分别测量上下文裁剪、专项咨询和项目记忆。保留能够在同一模型下产生可重复净收益的改动。

本章未运行参考 CLI，也没有复验源码注释中的内部 A/B 结果。可见的 `ABLATION_BASELINE` 分支说明工程有按启动环境关闭部分默认能力的实验入口。可见代码足以借鉴对照方法，模型质量、成本变化和功能可用范围仍应由 Nano 的独立试验确认。`src/entrypoints/cli.tsx:16`、`src/utils/planModeV2.ts:64`。
