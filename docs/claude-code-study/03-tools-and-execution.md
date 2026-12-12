# 03 工具与执行

Claude Code 的工具会把模型推理变成可检查的操作。读文件返回可定位的原文，补丁冲突说明需要重新核对哪项前置条件，诊断指出本次编辑引入的问题，命令结果提供独立于模型叙述的退出状态。由此形成的反馈回路能缩短模型根据猜测试错的时间。快照可以证实这些路径存在，代码完成率的提升幅度需要在固定模型和任务的对照试验中测量。

本章以参考快照 `2ca5dda` 为准，源码定位相对于 Claude Code 仓库。表中的候选工具还要经过构建特性、运行配置、会话模式及权限筛选。只有提示片段、导入点或占位实现的路径，按仓库可见的证据说明。

## 从工具声明到下一次模型请求

1. **组装给模型的工具集。** `getAllBaseTools` 列出当前构建和环境下的候选项，`getTools` 应用模式、整类拒绝规则及各工具自己的 `isEnabled` 判定。简化模式在普通分支仅暴露 Shell、读取和编辑。`assembleToolPool` 合入获准的 MCP 工具，内置工具优先、两组分别排序，以免 MCP 动态注册打散稳定的工具前缀。请求端可按模型和描述体积启用延迟加载，模型通过 `ToolSearch` 精确选名或用关键词找工具。小工具集的收益通常来自选择说明清楚，额外检索会增加一步请求。`src/tools.ts:193`、`src/tools.ts:262`、`src/tools.ts:307`、`src/tools.ts:345`、`src/services/api/claude.ts:1119`、`src/utils/toolSearch.ts:731`、`src/tools/ToolSearchTool/ToolSearchTool.ts:259`。
2. **把不同合约放在各自的位置。** `Tool` 声明用途、输入与可选输出 schema、运行状态、读取和并发属性、语义校验、权限检查、执行、进度、模型结果投影及 UI 渲染。`ToolUseContext` 携带本轮状态、取消信号、文件读取状态等。`buildTool` 补通用默认值，并发安全等语义仍由具体工具决定。模型看到的结果、TUI 展示和内部诊断可以各自做最合适的投影。`src/Tool.ts:158`、`src/Tool.ts:321`、`src/Tool.ts:362`、`src/Tool.ts:489`、`src/Tool.ts:745`。
3. **校验后再授权和执行。** `toolExecution` 先解析 schema，再运行语义校验，随后进入 PreToolUse、规则和会话授权，获准后才调用实际工具。Hooks 可以补上下文、修改输入或返回决策，拒绝和要求确认的规则仍会检查。结束后结果按原调用 ID 配对，并分途处理成功或失败 Hook。对接 MCP 时还需要在调用时处理服务状态。`src/services/tools/toolExecution.ts:615`、`src/services/tools/toolExecution.ts:683`、`src/services/tools/toolExecution.ts:800`、`src/services/tools/toolExecution.ts:921`、`src/services/tools/toolExecution.ts:1207`、`src/services/tools/toolExecution.ts:1483`、`src/services/tools/toolExecution.ts:1700`、`src/services/tools/toolHooks.ts:332`。
4. **按语义安排并发并准备续转。** 普通路径和流式执行器都依据已解析输入判断并发。只有相邻且明确可并发的调用一起跑，变更操作形成顺序屏障，未知与解析失败不获得并发资格。流式执行有排队、取消及回退清理。工具批次完成后，诊断等附件与结果一起进入后续模型步骤。取消只能阻止未运行的动作或尝试停止进行中的操作，已写入的文件仍需核对。`src/services/tools/toolOrchestration.ts:19`、`src/services/tools/toolOrchestration.ts:91`、`src/services/tools/StreamingToolExecutor.ts:105`、`src/services/tools/StreamingToolExecutor.ts:129`、`src/query.ts:714`、`src/query.ts:1580`。

## 代码探索、编辑和诊断

### 搜索先缩范围，再读原文

- `Glob` 找路径，`Grep` 找内容。后者支持目录、类型或 glob 范围，默认只返回命中文件，必要时才带匹配行、上下文或计数。两者有结果限额。这样能先缩到候选实现和测试，再读能证明实际行为的几段代码。搜索结果可能受限额、排除规则或索引状态影响，空结果应结合目录、模式和实际入口核对。`src/tools/GlobTool/GlobTool.ts:26`、`src/tools/GlobTool/GlobTool.ts:154`、`src/utils/glob.ts:66`、`src/tools/GrepTool/GrepTool.ts:33`、`src/tools/GrepTool/GrepTool.ts:411`。
- `Read` 按行或页读取，按文件类型处理文本、图片、PDF 和 Notebook，并施加体积、页数或 token 限制。相同的文本或 Notebook 读取，在路径、范围与修改时间满足条件时可以返回未变提示。代码明确跳过不完整视图和由写入产生的缓存状态，判断失败时回到真实读取。这个优化假定模型仍能找到此前版本，压缩后若原文不可定位，只回未变提示会丢失证据。`src/tools/FileReadTool/FileReadTool.ts:230`、`src/tools/FileReadTool/FileReadTool.ts:524`、`src/tools/FileReadTool/FileReadTool.ts:686`、`src/tools/FileReadTool/limits.ts:1`、`src/utils/fileStateCache.ts:4`。

### 编辑失败时，把修正所需的信息交回模型

`Edit` 用原字符串定位局部变更。工具提示限定先读、从读取结果取原文、保留实际缩进和选择唯一锚点。实现区分路径错误、工具选错、未读、文件在读取后有变化、目标不存在及多重匹配，并在相应分支指向重新读或扩大锚点。写入前再读当前文件，按条件备份，保留实际编码和行尾，然后同步编辑器视图与读取状态。它在前一次读和准备写入之间使用修改时间以及部分情况下的内容比较。Nano 现有的对象身份和内容摘要校验覆盖的是写入阶段的并发变更，适合保留。`src/tools/FileEditTool/prompt.ts:4`、`src/tools/FileEditTool/prompt.ts:12`、`src/tools/FileEditTool/FileEditTool.ts:223`、`src/tools/FileEditTool/FileEditTool.ts:275`、`src/tools/FileEditTool/FileEditTool.ts:416`、`src/utils/file.ts:84`。

`Write` 面向创建或整文件写入，现有文件也有读取及新鲜度检查。Notebook 走专用单元格操作而保留文档结构。`fileHistory` 在编辑前跟踪受覆盖内容，按快照记录、恢复和展示改动统计。这些证据与 Git diff 的用途不同。文件历史能描述哪些结构化编辑得到跟踪，Git 状态能帮助复核当前实际变更，任意 Shell 写入、外部程序修改和远端操作各有独立副作用。`src/tools/FileWriteTool/FileWriteTool.ts:94`、`src/tools/FileWriteTool/FileWriteTool.ts:247`、`src/tools/NotebookEditTool/NotebookEditTool.ts:90`、`src/utils/fileHistory.ts:86`、`src/utils/fileHistory.ts:198`、`src/utils/fileHistory.ts:347`、`src/utils/gitDiff.ts:49`。

### 类型、引用和新增错误形成反馈

| 路径 | 可见设计及质量作用 | 约束 |
| --- | --- | --- |
| 主动代码导航 | `LSP` 查询定义、引用、实现、符号、类型信息和调用层级，让模型找到同名符号的实际调用方。位置型的部分结果还会过滤 Git 忽略项。`src/tools/LSPTool/prompt.ts:3`、`src/tools/LSPTool/LSPTool.ts:254`、`src/tools/LSPTool/LSPTool.ts:336` | 工具暴露受 `ENABLE_LSP_TOOL` 和已连接服务器控制。服务器可能仍在初始化或未索引相关引用。`src/tools.ts:224`、`src/tools/LSPTool/LSPTool.ts:127`、`src/tools/LSPTool/formatters.ts:179` |
| IDE 增量诊断 | 编辑前通过 IDE 查受影响文件的诊断，编辑后按规范化路径与基线比较，只把新增问题提交给模型。能集中修本次改动带来的错误。`src/tools/FileEditTool/FileEditTool.ts:425`、`src/services/diagnosticTracking.ts:135`、`src/services/diagnosticTracking.ts:188`、`src/services/diagnosticTracking.ts:266` | 依赖已连接 IDE 及编辑器提供的数据。没有诊断、未连接和检查通过分别记录才有验收意义。`src/services/diagnosticTracking.ts:188`、`src/utils/attachments.ts:2854` |
| LSP 被动诊断 | Edit/Write 后通知文件变化及保存，`publishDiagnostics` 进入队列，按严重度排序，按文件及总量限额并跨轮去重，作为新诊断附件进入模型。即使模型没主动查类型，也能获得刚执行编辑的反馈。`src/tools/FileEditTool/FileEditTool.ts:491`、`src/services/lsp/passiveFeedback.ts:125`、`src/services/lsp/LSPDiagnosticRegistry.ts:42`、`src/services/lsp/LSPDiagnosticRegistry.ts:258`、`src/utils/messages.ts:3812` | 去重与改前基线差分是两条路径。本快照还有 Bash 可用才注入 LSP 诊断的条件。服务初始化、异步反馈和文件版本需要在验收中绑定。`src/services/lsp/manager.ts:145`、`src/utils/attachments.ts:2883` |

一个可快速验证的设计是用两个同名实现和跨文件调用的修复题，检查导航能否减少错改。另设一个已有诊断的工作树，在补丁后引入一个新的类型错误，检验反馈是否能定位新问题并保留原有错误的归属。真实 CLI、测试及发布包仍需用各自入口独立核对。

## 命令、权限、作业与输出

- **命令执行与隔离分层。** Bash 与 PowerShell 各自解析输入、校验路径和权限，复用 Shell provider 和进程封装。`Shell.exec` 为调用启动子进程，按当前工作目录和沙箱设置运行，并将中止、超时和输出状态交给 `ShellCommand`。沙箱适配器把配置转换给外部运行时，平台与依赖决定其能力。应用层允许、用户批准和操作系统隔离分别提供不同保障。PowerShell 还有平台与能力筛选。`src/tools/BashTool/BashTool.tsx:420`、`src/tools/PowerShellTool/PowerShellTool.tsx:349`、`src/utils/shell/shellToolUtils.ts:17`、`src/utils/Shell.ts:181`、`src/utils/Shell.ts:260`、`src/utils/sandbox/sandbox-adapter.ts:172`。
- **结果解释尽量反映命令的本义。** Bash 为少数常用命令解释退出码，例如搜索未找到和比较确有差异有各自含义。类型 schema 也可以做小范围容错，例如 Read/Grep 的十进制字符串可在本地按数值解析，精确布尔字符串可转换，同时让模型继续看到标准数值或布尔 schema。两类兜底都应控制适用范围，尤其复合 Shell 的最终状态无法仅靠命令名可靠推断。`src/tools/BashTool/commandSemantics.ts:19`、`src/tools/BashTool/BashTool.tsx:689`、`src/utils/semanticNumber.ts:3`、`src/utils/semanticBoolean.ts:3`。
- **授权带理由，按来源处理。** 工具级规则可以在模型调用前排除整个工具，也能在执行时根据输入触发批准或拒绝。权限对象分别携带决定、原因和建议更新。工作目录、沙箱与审批界面独立于 prompt。配置规则和自动分类的分支较多，测试需要覆盖工具或扩展声明有偏差时的失败、拒绝和取消。`src/utils/permissions/permissions.ts:137`、`src/utils/permissions/permissions.ts:473`、`src/utils/permissions/permissions.ts:1071`、`src/utils/permissions/permissions.ts:1171`、`src/utils/permissions/PermissionResult.ts:24`。
- **把真实进程和待办项分开。** 后台 Shell、前台/后台子代理、远端与队友都有任务状态与停止入口。命令后台化时返回任务 ID，用户或 Agent 可查看输出，任务框架把状态变化和输出增量转为通知。运行、完成、取消、失败和只是成功启动的含义不同。大日志落到会话所属文件，按偏移获取增量，进程与文件也有大小和回收约束。另一套 `TaskCreate/Get/List/Update` 使用带依赖和状态的代码工作待办项，`completed` 是这条待办的状态，测试是否通过要看命令证据。`src/utils/ShellCommand.ts:349`、`src/tasks/LocalShellTask/LocalShellTask.tsx:173`、`src/tasks/types.ts:12`、`src/tasks/stopTask.ts:38`、`src/utils/task/framework.ts:158`、`src/utils/task/diskOutput.ts:27`、`src/utils/task/diskOutput.ts:304`、`src/utils/tasks.ts:69`。
- **保持模型结果短，同时可追溯。** 命令的任务日志、工具结果持久化和会话上下文裁剪是三个层次。大工具输出按调用归档，模型收到预览和地址。工具预算还能在同一消息有多个大结果时做总量管理，恢复时重建已选的替换状态。对于失败的验证，至少应保留命令、目录、退出状态、有效错误片段以及完整证据的引用。`src/utils/task/TaskOutput.ts:32`、`src/utils/toolResultStorage.ts:137`、`src/utils/toolResultStorage.ts:189`、`src/utils/toolResultStorage.ts:769`、`src/utils/toolResultStorage.ts:960`。
- **验证反馈可以阻断正常结束。** PostToolUse 能在写入或命令结果之后返回额外信息，Stop Hook 的阻断反馈可进入下一步。源码记录过它与压缩恢复互相触发形成循环。对 Nano，更小的试验是在现有权限下由用户选定验证预设，最多给一次有明确预算的修正机会，仍失败时留下可复核证据。`src/services/tools/toolHooks.ts:39`、`src/query/stopHooks.ts:180`、`src/query.ts:1267`。

## MCP、工作树及底层辅助

- **MCP 运行时。** 连接管理器维护连通状态与有界重连。典型工具路径为协商服务能力、执行 `tools/list`、清理元数据、适配工具名称和输入 JSON Schema、通过本地权限流程、调用服务 `callTool`、转换结果及处理大输出。运行期还可处理服务过期、进度与面向用户的补充交互。IDE 诊断使用专门 RPC。服务描述和结果的来源不同于本地运行时，接入方需要明确能调用哪些服务和结果能够进入哪段对话。MCP 的插件发现与 Skill 扩展见扩展章节。`src/services/mcp/useManageMCPConnections.ts:88`、`src/services/mcp/client.ts:1688`、`src/services/mcp/client.ts:1743`、`src/services/mcp/client.ts:1813`、`src/services/mcp/client.ts:2116`、`src/services/mcp/client.ts:2720`、`src/services/mcp/client.ts:2813`、`src/services/mcp/client.ts:3092`。
- **Git 证据和工作树生命周期。** Git 工具辅助解析当前工作树的差异、分支与文件状态，创建隔离工作树后要明确目录归属和退出行为。退出工具验证当前会话创建的工作树，发现改动或未合并提交时要求显式决定。共享 Git 追踪用于识别命令动作与结果，范围与真实文件快照不同。安全的子任务合并仍依赖于父会话核对当前差异和目标分支。`src/utils/git.ts:472`、`src/utils/gitDiff.ts:49`、`src/utils/worktree.ts:702`、`src/utils/worktree.ts:902`、`src/tools/ExitWorktreeTool/ExitWorktreeTool.ts:174`、`src/tools/shared/gitOperationTracking.ts:189`。
- **本地性能与呈现。** `native-ts/file-index` 为文件选择和补全提供候选索引与排序，分片处理时让出事件循环。`native-ts/color-diff` 负责终端 diff 着色，`native-ts/yoga-layout` 负责终端布局。代码内容和验收结论分别由文件工具和独立验证提供。`src/native-ts/file-index/index.ts:43`、`src/native-ts/file-index/index.ts:325`、`src/native-ts/color-diff/index.ts:842`、`src/native-ts/yoga-layout/index.ts:403`。

## 工具目录索引

以下覆盖快照中 `src/tools` 的直接子目录。候选入口可见性由 `src/tools.ts:193`、`src/tools.ts:271` 及各工具自己的开关决定。

| 目录 | 主职责及入口 |
| --- | --- |
| `AgentTool` | 启动专门的前台、后台或按条件隔离的子代理，返回结论或任务引用。`src/tools/AgentTool/AgentTool.tsx:196` |
| `AskUserQuestionTool` | 结构化问题和候选选项，能附预览，并将实际选择及注释返给模型。`src/tools/AskUserQuestionTool/AskUserQuestionTool.tsx:109` |
| `BashTool` | Bash 执行、结果和后台生命周期，含 Shell 专用校验。`src/tools/BashTool/BashTool.tsx:420` |
| `BriefTool` | 特性开关下发送简报、附件或状态。`src/tools/BriefTool/BriefTool.ts:136` |
| `ConfigTool` | 受限的配置项读取和更新，写入走单独确认。候选注册受内部环境限制。`src/tools/ConfigTool/ConfigTool.ts:67`、`src/tools.ts:214` |
| `EnterPlanModeTool` | 进入 Plan 工作流并切换权限上下文。`src/tools/EnterPlanModeTool/EnterPlanModeTool.ts:77` |
| `EnterWorktreeTool` | 建立或进入本会话的隔离 Git 工作树。`src/tools/EnterWorktreeTool/EnterWorktreeTool.ts:77` |
| `ExitPlanModeTool` | 提交计划，按会话或队友状态申请批准，恢复执行模式。`src/tools/ExitPlanModeTool/ExitPlanModeV2Tool.ts:195`、`src/tools/ExitPlanModeTool/ExitPlanModeV2Tool.ts:243` |
| `ExitWorktreeTool` | 退出并保留或清理本会话工作树，核对未提交和未合并改动。`src/tools/ExitWorktreeTool/ExitWorktreeTool.ts:174` |
| `FileEditTool` | 精确替换已有文件的局部内容并形成差异。`src/tools/FileEditTool/FileEditTool.ts:86` |
| `FileReadTool` | 受控读取文本、多模态文件和 Notebook，维护已读状态。`src/tools/FileReadTool/FileReadTool.ts:337` |
| `FileWriteTool` | 文件创建或整文件写入，检查前置读与新鲜度。`src/tools/FileWriteTool/FileWriteTool.ts:94` |
| `GlobTool` | 按名称模式查找路径。`src/tools/GlobTool/GlobTool.ts:57` |
| `GrepTool` | 按内容搜索，支持不同输出模式和上下文长度。`src/tools/GrepTool/GrepTool.ts:160` |
| `ListMcpResourcesTool` | 枚举已连接 MCP 服务的资源。`src/tools/ListMcpResourcesTool/ListMcpResourcesTool.ts:40` |
| `LSPTool` | 主动语义型代码导航。`src/tools/LSPTool/LSPTool.ts:127` |
| `McpAuthTool` | 为需要认证的服务创建专用授权入口。`src/tools/McpAuthTool/McpAuthTool.ts:49`、`src/services/mcp/client.ts:2318` |
| `MCPTool` | 为动态 MCP 工具提供通用模板和显示格式。`src/tools/MCPTool/MCPTool.ts:27`、`src/services/mcp/client.ts:1770` |
| `NotebookEditTool` | 按单元格变更 Notebook，避免模型重写整份 JSON。`src/tools/NotebookEditTool/NotebookEditTool.ts:90` |
| `PowerShellTool` | PowerShell 命令执行与专用权限、结果和后台处理。`src/tools/PowerShellTool/PowerShellTool.tsx:272` |
| `ReadMcpResourceTool` | 按 MCP 服务和资源 URI 读取内容。`src/tools/ReadMcpResourceTool/ReadMcpResourceTool.ts:49` |
| `RemoteTriggerTool` | 特性开关下管理远端触发器的生命周期。属于远端状态操作。`src/tools.ts:36`、`src/tools/RemoteTriggerTool/RemoteTriggerTool.ts:46` |
| `REPLTool` | 可见基础工具表和常量，内部 REPL 主实现由条件导入引用。`src/tools/REPLTool/primitiveTools.ts:28`、`src/tools.ts:16` |
| `ScheduleCronTool` | 特性开关下创建、列出和删除定时任务，区分会话与持久作业。`src/tools.ts:29`、`src/tools/ScheduleCronTool/CronCreateTool.ts:56`、`src/tools/ScheduleCronTool/CronListTool.ts:37`、`src/tools/ScheduleCronTool/CronDeleteTool.ts:35` |
| `SendMessageTool` | 给队友或协作会话传消息，另有受控的计划审批等结构化消息。`src/tools/SendMessageTool/SendMessageTool.ts:520` |
| `shared` | Git 操作跟踪与队友启动的共享实现。`src/tools/shared/gitOperationTracking.ts:189`、`src/tools/shared/spawnMultiAgent.ts:1088` |
| `SkillTool` | 按名称解析并执行已授权的 Skill，复用命令处理、权限和进度通道。`src/tools/SkillTool/SkillTool.ts:331` |
| `SleepTool` | 快照保留可中断等待工具的提示片段，实际执行模块由特性导入引用。`src/tools/SleepTool/prompt.ts:3`、`src/tools.ts:25` |
| `SyntheticOutputTool` | 非交互且配置 JSON schema 的路径可创建合成结果工具，通过结构化调用交付最终数据。`src/tools/SyntheticOutputTool/SyntheticOutputTool.ts:25`、`src/cli/print.ts:1494` |
| `TaskCreateTool` | 建立带目标、描述和状态的待办任务。`src/tools/TaskCreateTool/TaskCreateTool.ts:48` |
| `TaskGetTool` | 获取某个待办的详情和依赖。`src/tools/TaskGetTool/TaskGetTool.ts:38` |
| `TaskListTool` | 展示待办列表和当前状态。`src/tools/TaskListTool/TaskListTool.ts:33` |
| `TaskOutputTool` | 读取或等待运行中任务的输出与终态。`src/tools/TaskOutputTool/TaskOutputTool.tsx:144` |
| `TaskStopTool` | 请求停止正在运行的任务并报告处理结果。`src/tools/TaskStopTool/TaskStopTool.ts:39` |
| `TaskUpdateTool` | 更新待办状态、依赖、负责人及说明。`src/tools/TaskUpdateTool/TaskUpdateTool.ts:88` |
| `TeamCreateTool` | 建立队友协作所需的团队及共享任务状态。`src/tools/TeamCreateTool/TeamCreateTool.ts:74` |
| `TeamDeleteTool` | 确认仍在运行的队员后清理团队。`src/tools/TeamDeleteTool/TeamDeleteTool.ts:32`、`src/tools/TeamDeleteTool/TeamDeleteTool.ts:71` |
| `testing` | 测试环境专用权限工具，可测试同意、拒绝等流程。`src/tools/testing/TestingPermissionTool.tsx:12`、`src/tools.ts:244` |
| `TodoWriteTool` | 写当前任务的轻量 TODO 状态，属于与任务列表滚动切换的工作安排工具。`src/tools/TodoWriteTool/TodoWriteTool.ts:31`、`src/utils/tasks.ts:133` |
| `ToolSearchTool` | 按名字或关键词检索延迟暴露的工具。`src/tools/ToolSearchTool/ToolSearchTool.ts:304` |
| `WebFetchTool` | 对指定 URL 获取内容并提取与问题相关的信息，保留重定向与结果边界。`src/tools/WebFetchTool/WebFetchTool.ts:66`、`src/tools/WebFetchTool/WebFetchTool.ts:208` |
| `WebSearchTool` | 按模型与供应商能力委派网页搜索，输出来源链接和结构化命中。`src/tools/WebSearchTool/WebSearchTool.ts:152`、`src/tools/WebSearchTool/WebSearchTool.ts:254` |

`src/tools.ts:14`、`src/tools.ts:89` 还引用若干内部或特性门控的工具，例如 Workflow、终端捕获及计划验证。缺失主实现的条目只用于说明注册层留出的边界，不能据此判断该快照中对应功能可运行。

## Nano 的最小改进与验收

| 改进 | Nano 已有基础 | 首次验收 |
| --- | --- | --- |
| 改善模型看到的补丁说明与错误回执 | 严格的 hunk 匹配、预检到写入之间的身份与摘要核对、部分应用的记录。Nano `src/agent/execution/patchText.ts:205`、`src/agent/execution/windows/patch.ts:163`、`src/agent/execution/types.ts:433` | 在现有 schema 放入精炼的补丁示例。用结构化原因与有限重读建议覆盖歧义锚点、并发改动、接口失败及部分应用。双平台验证冲突不会误写，同模型对比补丁重试和无关变更。 |
| 搜索和读取优先返回高信号结果 | 工作区文件后端已经支持路径核对、行号、分页及原始历史回查。Nano `src/agent/execution/files.ts:411`、`src/agent/tools/history.ts:193` | 保留字面搜索的入口，增加范围过滤和路径结果。用含同名文件、生成目录、不同换行的夹具，测首次找到正确实现的位置、重复读取次数和工具字符数。读取去重需要可取回完整原文。 |
| 给改动注入可核对的验证结果 | 审阅已整理命令、退出、输出、超时和未结算状态。Nano `src/agent/sessions/review.ts:121`、`src/agent/sessions/review.ts:174` | 先用显式开启的定向检查，记录改前基线，改后只返新增诊断，按 worktree 和内容版本绑定。覆盖旧错误、新错误、无诊断、过期结果、退出非零与取消。确认模型能修正新错误，保留真实验证命令及回执。 |
| 给工具质量加真实仓库任务 | 现有工具选择与多轮评估覆盖操作匹配、调用效率和终稿评分。Nano `src/eval/multi/scoring.ts:62`、`src/eval/multi/scoring.ts:172` | 固定提示、模型、提交及预算，分别替换工具说明、搜索返回或验证反馈。主指标为独立行为测试通过和首轮完成，辅以误改位置、无关 diff、未报告的失败、调用成本及盲审可维护性。 |

试验显示需要语义引用时再推进完整 LSP。工具体积或外部调用已妨碍定位时，独立比较延迟发现和 MCP 的收益。这样能先验证错误是否更容易纠正，再决定值得承担哪些扩展运行成本。
