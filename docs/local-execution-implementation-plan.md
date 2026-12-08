# 本地执行与终端界面实施计划

本次发布为 Nano CLI Agent 增加原生 Windows 本地执行，并用 OpenTUI 取代 Ink。Agent 继续通过现有 OpenAI 兼容网关调用模型。在用户启动 CLI 的目录中读写文件、运行 PowerShell 命令或执行代码。执行、审批和进程管理均在本机完成，无需 Codex CLI、DeepSeek Harness CLI、WSL、Docker 或托管执行服务。保留未来接入 macOS 和 Linux 的后端接口。

现有交互 CLI 尚未注册真实的 `runCommand`。单轮评估只让模型选择工具，多轮评估使用模拟工作区，会话历史中也有使用该名称的历史结果。本计划将生产工具迁为 `execCommand` 等接口，并分别覆盖模型决策、模拟环境和真实 Windows 权限。参见[智能体基础中的 Shell & Code Execution](ai-agents-fundamentals.md#shell--code-execution)、[Sandboxed Execution](ai-agents-fundamentals.md#sandboxed-execution)和[现有评估说明](../README.md#运行评估)。

## 发布范围和顺序

| 阶段 | 交付 | 进入下一阶段的条件 |
| --- | --- | --- |
| 0 | 在 Windows x64 上运行一次性依赖探针 | 从打包的依赖探针实际创建 OpenTUI 渲染器，并验证受限和宿主进程原语 |
| 1 | 定义执行会话、工具协议与权限状态 | 用假后端验证网络和模型之外的工具行为 |
| 2 | 接入 Windows 执行后端和结构化文件工具 | 用普通用户和真实临时目录验证文件边界及进程回收 |
| 3 | 接入执行工具、审批和 OpenTUI | 命令跨对话轮次运行，用户能审批、检查输出、接管终端和停止作业 |
| 4 | 迁移评估并验证安装产物 | 兼容历史记录，评估使用模拟后端，Windows 安装包通过端到端验收 |

## 阶段 0 · 核验运行时和进程原语

- Windows x64 发布包以 Node.js 26.4.0 及以上的 26.x 为基线，保留 ESM，交互入口使用 `--experimental-ffi`。`src/cli.ts` 先检查版本，再动态加载 `@opentui/core`。若当前 Node 需要 FFI 启动参数，由入口使用 `process.execPath`、受信任的脚本路径和固定参数重新启动一次，继承原终端与退出状态。开发入口使用本仓库解析出的 `tsx` loader，发布入口使用 `dist` 中的 JavaScript。`--help` 和 `eval` 不进入 TUI 初始化。当前开发环境使用 Node 24.19.0，未满足 OpenTUI Node 原生验收要求。 [OpenTUI 运行时支持](https://opentui.com/docs/getting-started/runtime-support/) · [Node 26.4 FFI](https://nodejs.org/download/release/v26.4.0/docs/api/ffi.html)
- 使用一次性的最小包验证原生组合，锁定通过测试的 `@opentui/core` 和 `node-pty` 版本，并验证可选原生包 `@opentui/core-win32-x64`。从干净目录安装该探针并调用 `createCliRenderer`、创建嵌入终端、画一帧并销毁。再用探针启动 ConPTY，验证输入、窗口尺寸变化、输出、退出和清理。该阶段不依赖 Nano 的完整发布包。 [OpenTUI 发布要求](https://opentui.com/docs/ship/deploy/) · [OpenTUI 嵌入终端](https://opentui.com/docs/components/embedded-terminal/) · [node-pty](https://github.com/microsoft/node-pty)
- 使用精确版本 `@deepseek-ai/dsh-sandbox-windows-acl@0.2.2-rc.5` 的公开 `AclSandbox`。实际发布类型的 `spawn` 接收程序、参数、工作目录和 stdio 形态，默认管道模式在 `wait()` 结束时返回缓冲结果。原型需验证其 `stdio: "inherit"` 路径经独立 Node helper 提供双向流与进程树回收，并验证 `tempDir: null` 配合工作区内的 `TEMP`、`TMP` 后能运行 PowerShell、Git、Node 和 `pnpm`。记录 PowerShell 语言模式及不兼容项。 [固定版本 npm 元数据](https://registry.npmjs.org/@deepseek-ai%2Fdsh-sandbox-windows-acl/0.2.2-rc.5) · [DSH Windows ACL](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/sandbox/sandbox-windows-acl/README.zh.md)

## 阶段 1 · 固定执行会话与工具契约

在 [`src/cli.ts`](../src/cli.ts) 启动时将 `process.cwd()` 解析为真实目录，得到不可变的工作区根。启动子目录就是本会话根，命令里的 `cd` 只影响那个进程。`--write-scope workspace` 为默认值，使用系统执行后端约束文件写入。`--write-scope host` 由用户显式选择，使用当前 Windows 用户账户可获得的宿主权限。会话内使用 `/permissions workspace` 收回宿主权限。`src/agent/` 持有执行会话和策略，`src/ui/` 只负责渲染和转发真实用户事件。`runAgent` 通过运行选项接收执行会话，工具注册表只在执行会话可用时注册本地能力。保留用裸消息数组调用 `runAgent` 的现有入口。 [CLI 入口](../src/cli.ts) · [Agent 循环](../src/agent/runAgent.ts) · [工具注册表](../src/agent/tools/registry.ts)

### 命令与代码工具

| 工具 | 输入和行为 |
| --- | --- |
| `execCommand` | 接收非空 `command` 和 `description`，可选 `cwd`、`yieldTimeMs`、`timeoutMs`、`inputMode` 和 `hostReason`。`cwd` 默认会话工作区根，相对路径从工作区根解析，可指定当前权限可访问的外部目录，写入范围仍以启动工作区为准。`inputMode` 接受 `none`、`pipe` 或 `pty`，默认 `none` 并关闭程序 stdin。`pipe` 保留管道输入，`pty` 需要宿主授权。`hostReason` 请求对当前命令使用宿主权限。 |
| `writeStdin` | 接收 `sessionId` 和可选 `chars`、`cursor`、`waitMs`、`closeStdin`。省略或传入空 `chars` 且不关闭 stdin 时，只读取状态及新增输出。非空输入写入该进程，`closeStdin` 仅适用于 `pipe`，已结算作业只允许读取。 |
| `listExecutions` | 返回本次 CLI 会话中仍在运行和近期已结算的作业，附 `sessionId`、描述、启动时间、状态、执行范围和可读取日志区间。 |
| `stopExecution` | 接收 `sessionId` 并发起进程树回收。Job 确认进程树退出前返回 `stopping`，回收完成后为 `stopped`。重复停止复用同一次回收，找不到的 ID 给出确定的工具错误。 |
| `runCode` | 接收 `language`、`source`、`description`，复用 `execCommand` 的启动参数和权限语义。初版接受 `javascript` 和 `python`。将临时 `.mjs` 或 `.py` 文件作为 argv 直接传给固定的 Node 或已安装的 Python，完成或取消后清理。解释器不可用时返回 `unavailable`。 |

### 结构化文件工具

| 工具 | 输入和行为 |
| --- | --- |
| `listFiles` | 接收可选目录与分页参数，根目录为默认，返回目录项及后续位置。 |
| `readFile` | 接收 `path`、可选的起始行和最大行数，返回带行号的文本与后续位置。二进制文件返回文件类型及无法按文本读取的原因。 |
| `searchFiles` | 接收 `query`、可选目录和分页参数，按字面量查找并返回匹配文件、行号和行文本。 |
| `applyPatch` | 接收补丁文本和可选的 `hostReason`。写入前验证目标与补丁上下文，返回已应用的文件与冲突。文件已被用户或其他作业改动时，报告冲突与已发生的变更。 |

相对路径从工作区根解析。只读文件操作可访问当前用户有权读取的外部路径。工作区文件写入走同一受限后端，工作区外的写入须明确显示路径与改动意图并获宿主授权。启动路径、命令 `cwd` 和文件工具边界都以解析后的实际目录为准。遇到非预期的重解析点、设备路径、不可验证的路径或卷时，拒绝受影响的操作。文件工具确认实际打开的文件或目录后再操作。 [Windows 重解析点](https://learn.microsoft.com/en-us/windows/win32/fileio/reparse-point-operations)

### 作业、时间和输出

- 每个命令启动生成本次 CLI 会话内唯一的执行 `sessionId`，供 `writeStdin`、`listExecutions` 和 `stopExecution` 关联。`yieldTimeMs` 默认 10 秒，`writeStdin.waitMs` 默认 `0`，两者接受 `0` 至 `10000` 的整数。等待结束时仍在运行的作业继续存在。`timeoutMs` 是独立的可选硬超时，接收正整数，启动程序后开始计时，到时终止进程树。等待用户决定期间不计入执行时间。关闭 CLI 后，下一次启动不能恢复旧执行 ID 或进程。
- 工具返回 `status`、实际 `scope`、`cwd`、使用的 shell 方言、可用的 `sessionId`、执行时长、进程退出码和输出页。区分 `running`、`stopping`、`exited`、`timed_out`、`stopped`、`denied`、`unavailable` 和 `spawn_failed`。正常退出携带真实退出码，非零退出仍保留诊断输出。审批拒绝、取消启动及初始化失败没有可操作的作业。平台能识别的权限错误与程序自身报错分别呈现，普通非零退出不足以判定沙箱拒绝。
- 每份作业日志最多保留 256 KiB，管道区分 stdout 与 stderr，PTY 记录终端合流。读取游标采用单调的输出位置，标明过期、截断及 `nextCursor`。模型每次拿到最多 16 KiB 的输出页，按 UTF-8 边界截断，超量时继续排空管道并丢弃超出预算的前缀。TUI 的终端滚动区使用独立的有界视图，原始 VT 字节只送终端组件，工具摘要使用安全文本。
- 单轮取消中断模型、待审批与尚未交回的前台执行。已交回的作业跨轮存在，可由用户或 `stopExecution` 停止。会话退出、终端断开或监督进程失联时清理所有作业。终止会结束进程及后续输出，已经发生的文件变更由工具结果如实保留。

## 阶段 2 · 实现 Windows 后端

### 工作区执行

1. 在 `src/agent/` 下实现平台无关的执行器接口与作业管理。固定输入包括已解析的工作区根、实际权限、程序与参数、`cwd`、stdin 模式和取消信号。固定输出包括字节流、启动状态、退出和终止结果。未来 macOS、Linux 各自实现执行器，初版对尚无可用后端的平台返回 `unavailable`。
2. 为每个工作区命令启动受信任的 Node helper。在 helper 创建 `AclSandbox` 时传入 `mode: "workspace-write"`、`writableDirs: [workspaceRoot]`、`writeSid: workspaceWriteSid(workspaceRoot)` 和 `tempDir: null`。将子进程 `TEMP` 和 `TMP` 放在同一工作区内的会话临时目录，预先检查实际路径并在退出后清理。由 helper 调用 `init()` 和 `spawn({ stdio: "inherit" })`，使父进程可边读边限制 stdout、stderr，用 DSH 的 kill-on-close Job 管理受限进程。
3. 先在可信进程中筛选环境变量，再启动 helper 和 PowerShell。保留运行工具所需的 Windows 环境和工具路径，排除 Agent 网关、追踪及其他传给 Agent 的凭据。使用 Node 子进程 IPC 通道传递配置和真实启动状态，payload 只继承用于执行的标准流。helper 侦测 IPC 断开后退出，由 Job 清理 payload。用绝对路径优先启动 `pwsh.exe`，不可用时选择 Windows PowerShell 5.1，关闭 profile。向模型和 TUI 提供实际方言。分别验证多行命令、Unicode 传输、PowerShell 命令和原生程序的退出码，以及 5.1 与 7 的脚本编码及链式语法差异。 [PowerShell CLI 方言](https://docs.pi.dev/latest/windows#let-the-model-use-powershell)
4. 在建立继承 ACE、Low 完整性和受限令牌后才运行命令。失败时报告 `unavailable` 或 `spawn_failed`，不启动宿主进程替代。工作区根需要是可由启动用户授权的本地 NTFS 目录。非所有者、卷根或其他无法安全授权的目录给出可定位的 `unavailable`。首次在当前 CLI 会话配置工作区权限前，TUI 显示工作区实际路径和将要建立的常驻 ACE 及 Low 标签。退出时释放令牌及会话资源，常驻授权不会随进程退出拆除。声明并验证 NTFS 硬链接共享对象的边界，覆盖常见 `pnpm` 依赖形式。文件 ACL 约束写入和删除，读取、联网及 `.env` 文件可见性需要独立边界。 [DSH Windows ACL 机制与边界](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/sandbox/sandbox-windows-acl/README.zh.md)

### 宿主管道与交互终端

- Windows x64 发布包包含自有 Win32 helper。可信 launcher 在创建时通过 Job 属性绑定目标，确保目标运行前就置于受管理的进程树内。Job 禁止 breakaway，使用独占的 kill-on-close 句柄。helper 监控监督进程和取消通知，在正常结束、取消、硬超时和监督进程退出时关闭 Job。普通宿主执行使用管道。宿主 PTY 由 `node-pty` 创建 ConPTY 并只启动该可信 launcher，launcher 再在 Job 内启动目标程序。管理员提升交给 Windows 与用户。 [Job Objects](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects) · [ConPTY](https://learn.microsoft.com/en-us/windows/console/creating-a-pseudoconsole-session) · [node-pty 的权限模型](https://github.com/microsoft/node-pty#security)
- 控制通道和终端 stdin 明确分离。命令、参数、有效权限及启动信号由受信任的 supervisor 传入。终端输出、模型文本与子进程不能替代控制消息。验证 UI、Node 和 helper 分别异常退出时能终止孙进程。完整安装产物通过进程测试后，才发布 `inputMode: "pty"` 能力。

## 阶段 3 · 权限流程与 OpenTUI

### 审批

工作区默认直接执行授权范围内的命令。全局安装、修改工作区外的文件或需要 PTY 时，可明确请求宿主执行。终端展示完整命令或补丁、工作目录、范围与理由，并由用户选择拒绝、仅本次或本会话剩余时间。拒绝作为显式工具结果返回，等待中按 Esc 按本轮取消处理。默认选中拒绝，审批等待时屏蔽会话输入和终端透传。一次批准只消费一次，目标参数发生变化就生成新的请求。

Node 持有审批请求，绑定会话、活动轮、工具调用和准备启动的不可变命令。状态由 `pending` 转为 `approved`、`denied` 或 `cancelled`，同一个请求只结算一次。每次启动前再次检查取消信号和当前权限时效。并发工具调用的审批依次显示，延迟或重复的按键与旧审批 ID 无法批准新请求。仅本次批准启动的宿主作业允许查看输出和停止，模型非空 `writeStdin` 需单独审批。本会话批准允许后续宿主调用，直到显式撤销、CLI 退出或会话丢失。

`/permissions workspace` 在一次状态更新中撤销宿主授权并使旧权限版本失效，立即拒绝新宿主启动与输入，再取消等待中的宿主审批和未启动的命令，最后停止本会话尚在运行的宿主进程树。已经在工作区后端运行的命令继续。TUI 显示收回与进程回收结果。对包含多个步骤的复合命令，先前工作区执行可能已经写入文件，改用宿主执行需要检查前一次输出和影响，不能因任意失败静默重放整段命令。

### 界面

1. 把 [App.tsx](../src/ui/App.tsx) 的会话所有权、运行选项、Laminar 关联、停止逻辑和输入历史迁到 TypeScript 控制器。保留 `runAgent` 的文本增量、工具调用、工具结果和取消回调。控制器管理权限与作业，渲染器订阅状态。OpenTUI 和 Agent 在同一 Node 进程内协作。
2. 使用 `@opentui/core` 的单一全屏渲染器，显示工作区和实际权限、可滚动对话、可折叠工具输出、活动作业及编辑区。保留输入历史、长文本粘贴、Unicode 宽度与光标处理、窗口 resize 和 token 用量。退出时销毁渲染器并恢复终端。全屏模式采用应用内滚动，退出后外层终端恢复原屏幕。 [OpenTUI Renderer](https://opentui.com/docs/core-concepts/renderer/)
3. 使用 `EmbeddedTerminalRenderable` 展示已授权的宿主 ConPTY。`node-pty` 输出写入终端组件，组件编码的键盘与粘贴发送给对应作业，布局变更同步到 PTY。终端自动响应走限定的 PTY 传输通道。用户用显式焦点切换在终端和对话间移动，审批与应用关闭快捷键先于终端处理。宿主权限撤销时清空与已停作业关联的输入和聚焦状态。 [OpenTUI 嵌入终端及 I/O](https://opentui.com/docs/components/embedded-terminal/)
4. 验收新界面的正常、取消和退出路径后，移除 Ink、`ink-spinner`、React、相关类型和旧 JSX 界面，保留 `tsx` 源码运行与 Node 测试。保持输入历史内容与已存在文件兼容。把新增进程控制状态、审批记录和其他可信诊断留在会话或 Agent 管理的目录内，避免用工作区内可编辑文件作为授权来源。

## 阶段 4 · 迁移评估和检查发布产物

### 评估与历史兼容

- 单轮评估告知模型新工具及相应选择标准，工具定义不接真实 `execute`。文件读取、搜索、补丁、执行测试与纯问答分别按新 schema 评分。多轮评估给新文件工具和执行工具接同一内存工作区及模拟作业，保留操作顺序、等价路径、失败后重试、重复调用及 `maxSteps` 的断言。既有数据中预填的 `runCommand`、工具调用 ID、历史文本和报告继续作为原始材料读取。当前评估新增或迁移用例时保留稳定 `taskId` 和可追溯的预期语义，标注评分契约改变的版本。 [单轮评估工具](../src/eval/single/tools.ts) · [多轮评估执行器](../src/eval/multi/executor.ts)
- 新结果以有界结构化输出进入 `SessionHistory`，保留退出状态与 `toolCallId` 配对。临时预览只供 TUI，中间输出不为模型生成新的工具结果。现有 `searchHistory` 和 `readHistoryItem` 继续读取旧文字、JSON 与错误记录，压缩后通过原记录 ID 回查。轮次仅在最终答复成功时提交对话历史。作业日志按 `sessionId` 保留在本次 CLI 会话内，已交回的作业在下轮仍可查。对话记录原样保留，任务日志无需倒写到已成功提交的过去轮次。 [会话历史](../src/agent/context/sessionHistory.ts) · [历史工具](../src/agent/tools/history.ts)
- 本地执行输出会进入必要的模型请求。更新 Laminar 记录策略与文档，避免把 shell 原始输出、审批原文或宿主凭据额外上报为工具追踪。保持关闭追踪时无追踪网络请求。现有模型网关与网页搜索配置按各自入口处理。

### 发布验收

| 环节 | 必须通过的验证 |
| --- | --- |
| TypeScript 单测 | CLI 参数和启动目录，工具 schema，等待与硬超时的差别，输出分页和 Unicode，作业跨轮，旧日志检索，一次性审批、两条并发申请、拒绝和取消竞态，撤销后的新调用拒绝及结果。 |
| Windows 进程与 ACL | 在普通账户的本地 NTFS 临时目录运行真实夹具。工作区内创建、修改、重命名及删除成功，验证工作区之外的哨兵保持完整，覆盖绝对路径、链接和目录重解析点。记录硬链接共享对象的已知边界，通过批准的宿主夹具验证单次例外及权限回收。验证退出码、输出持续排空、超时、关闭应用及监督进程异常退出都能回收受管理的子孙进程。 |
| OpenTUI 和 ConPTY | 用测试渲染器和实际终端检查窄屏、中文和表情宽度、快速流式更新、输入历史、粘贴、resize、焦点、审批期间的输入独占、ANSI 安全、正常退出和错误恢复。用本地模拟模型走起一个经授权的 PTY，发送输入、读取结果并撤销权限。 |
| 打包和安装 | 在 Windows x64 CI 预构建 Win32 helper，随 `dist` 和生产依赖打包。安装后按实际 npm bin 启动，验证 FFI、对应 DLL、`koffi`、`node-pty` 和 helper 能在无源码、无开发依赖及无编译工具的环境加载。验证 `pnpm start` 的源码入口及发布入口。初版只把实测通过的平台发布为本地执行可用。 |

依次运行相关 `node --test` 用例和受影响文件的 ESLint，再运行 `pnpm test`、`pnpm check`、`pnpm build` 及 Windows 打包验收。外部模型与 Laminar 评估仅在具备配置并需要比较模型选择时执行。核对 [README.md](../README.md) 和适用的配置示例中 Node 版本、PowerShell 方言、权限参数、作业控制、Windows 边界和故障说明。当前已通过的会话、评估和 Ink 兼容性用例是迁移基线，原生后端、新终端与发布包需要各自的真实验证。
