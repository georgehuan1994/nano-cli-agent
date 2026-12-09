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
| 4 | 迁移评估并验证安装产物和 F5 自开发 | 兼容历史记录，评估使用模拟后端，Windows 安装包和真实仓库调试入口通过端到端验收 |

## 阶段 0 · 核验运行时和进程原语

- Windows x64 发布包以 Node.js 26.4.0 及以上的 26.x 为基线，保留 ESM，交互入口使用 `--experimental-ffi`。仓库通过 pnpm 安装同一范围的项目级开发运行时，用 `pnpm exec node --version` 核对版本。`src/cli.ts` 先检查版本，再动态加载 `@opentui/core`。若当前 Node 需要 FFI 启动参数，由入口使用 `process.execPath`、受信任的脚本路径和固定参数重新启动一次，继承原终端与退出状态。开发入口使用本仓库解析出的 `tsx` loader，发布入口使用 `dist` 中的 JavaScript。`--help` 和 `eval` 不进入 TUI 初始化。 [OpenTUI 运行时支持](https://opentui.com/docs/getting-started/runtime-support/) · [Node 26.4 FFI](https://nodejs.org/download/release/v26.4.0/docs/api/ffi.html)
- 使用一次性的最小包验证原生组合，锁定通过测试的 `@opentui/core` 和 `node-pty` 版本，并验证可选原生包 `@opentui/core-win32-x64`。从干净目录安装该探针并调用 `createCliRenderer`、创建嵌入终端、画一帧并销毁。再用探针启动 ConPTY，验证输入、窗口尺寸变化、输出、退出和清理。该阶段不依赖 Nano 的完整发布包。 [OpenTUI 发布要求](https://opentui.com/docs/ship/deploy/) · [OpenTUI 嵌入终端](https://opentui.com/docs/components/embedded-terminal/) · [node-pty](https://github.com/microsoft/node-pty)
- 使用精确版本 `@deepseek-ai/dsh-sandbox-windows-acl@0.2.2-rc.5` 的公开 `AclSandbox`。实际发布类型的 `spawn` 接收程序、参数、工作目录和 stdio 形态，默认管道模式在 `wait()` 结束时返回缓冲结果。原型需验证其 `stdio: "inherit"` 路径经独立 Node helper 提供双向流与进程树回收，并验证 `tempDir: null` 配合工作区内的 `TEMP`、`TMP` 后能运行 PowerShell、Git、Node 和 `pnpm`。记录 PowerShell 语言模式及不兼容项。 [固定版本 npm 元数据](https://registry.npmjs.org/@deepseek-ai%2Fdsh-sandbox-windows-acl/0.2.2-rc.5) · [DSH Windows ACL](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/sandbox/sandbox-windows-acl/README.zh.md)

### 阶段 0 验收记录

2026-12-09 在 Windows 11 Pro 25H2 x64（build `26200.6584`）上实测，外层进程使用管理员的 High 完整性令牌。两个探针分别在仓库外的干净目录安装，通过仓库 `pnpm exec node -p process.execPath` 得到的 Node 绝对路径运行。OpenTUI 探针由 `pnpm pack` 打包，再由空项目安装 `.tgz`。两组探针均在新目录用冻结锁文件复装并通过复验，ACL 探针的 18 项断言包含对已知限制的检查，权限变更限定在专用 NTFS 临时工作区。阶段 2 仍需在普通账户下验收。 [相关概念](ai-agents-fundamentals.md#shell--code-execution)

| 组件 | 通过版本或构件 |
| --- | --- |
| 项目运行时 | Node.js `26.15.0` 与 pnpm `11.25.0`。OpenTUI 入口启用 `--experimental-ffi`。 |
| OpenTUI Core | `@opentui/core@0.9.17`，pnpm 自动安装 `@opentui/core-win32-x64@0.9.17`，实测加载 `opentui.dll`。 |
| Windows PTY | `node-pty@1.1.0`，设置 `useConptyDll: true`。随包的 `conpty.dll` 和 `OpenConsole.exe` 文件版本均为 `1.23.2510.08001`。 |
| Windows ACL | `@deepseek-ai/dsh-sandbox-windows-acl@0.2.2-rc.5`，`@deepseek-ai/dsh-win32-process@0.2.2-rc.5`，`koffi@3.1.1` 与 `@koromix/koffi-win32-x64@3.1.1`。 |

| 探针 | 通过的断言 |
| --- | --- |
| OpenTUI 原生渲染 | 在真实外层 ConPTY 中调用 `createCliRenderer()`，创建嵌入终端并写入标记，在实际输出的 VT 帧中捕获该标记。等待 `renderer.closed` 后确认退出备用屏幕、退出码为 `0`、进程已回收。 |
| ConPTY 交互与清理 | 子进程收到并回显 `k`，报告窗口由 `80×25` 变为 `101×37`。交互退出返回预设的 `17`，强制关闭返回 `1`。独立 PTY 宿主写完结果后显式退出，外层确认宿主、渲染进程及两个交互夹具的 PID 均已消失，探针退出码为 `0`。 |
| AclSandbox 默认管道 | `wait()` 返回相互独立的 `stdout`、`stderr` 缓冲区，各 `16` 字节，退出码为预设的 `17`。 |
| AclSandbox 继承标准流与 Job | 独立 Node helper 启动受限夹具，探针主进程在退出前收到准备标记、写入 UTF-8 输入并收到回显，`stderr` 保持独立。`wait()` 的两个缓冲区为空，退出码为 `23`。另用已启动的子、孙进程确认正常结束与强制终止 helper 两种情况下 PID 均消失。 |
| AclSandbox 工作区与工具 | `tempDir: null`，`TEMP` 和 `TMP` 均指向工作区内的 `tmp`。Node `26.15.0` 写入成功，相邻目录的夹具哨兵写入返回 `EPERM` 且内容保持。Git `2.55.0.windows.5` 的版本查询、`init` 和 `status` 通过，pnpm `11.25.0` 的版本查询、`exec` 和 `run` 通过，后两项实际执行 Node `26.15.0`。两版受限 PowerShell 通过 `&` 调用 Git、项目 Node 和 pnpm 脚本，三个命令的 `$LASTEXITCODE` 均为 `0`。 |
| PowerShell 临时文件 | Windows PowerShell `5.1.26100.6584` 和 PowerShell `7.7.0` 均报告 `FullLanguage`，均能在工作区临时目录创建和删除 `New-TemporaryFile` 生成的文件。 |

#### 兼容性记录

- `node-pty@1.1.0` 使用系统 ConPTY 强制关闭时复现 `AttachConsole failed`。随包 ConPTY 完成同样的交互和关闭验证，且本次运行没有这条诊断。两种模式仍可能留下活动的 Node 句柄，`1.2.0-beta.19` 也复现了宿主无法自然退出。验收使用可显式结束的独立 PTY 宿主，宿主确认会话退出并写完输出后结束自身，再由外层核对 PID。阶段 2 的宿主 Job 仍需验证整棵进程树回收。 [系统 ConPTY 关闭竞态](https://github.com/microsoft/node-pty/issues/952) · [宿主退出问题](https://github.com/microsoft/node-pty/issues/887)
- AclSandbox 探针的 pnpm 配置单独允许 `koffi@3.1.1` 的安装脚本使用 Windows x64 预编译构件。pnpm 通过项目 Node 直接执行已解析的 `pnpm.cjs`，使受限环境中的版本查询、`exec` 和 `run` 都使用项目运行时。Windows 的现有 `pnpm.cmd` 会优先调用与它同目录的全局 Node。
- 精简环境需保留 `PATHEXT`。移除后，两版 PowerShell 即使收到完整 `.exe` 路径，也可能没有命令输出且 `$LASTEXITCODE` 为空，宿主对照组同样复现。探针加入 `.COM;.EXE;.BAT;.CMD` 后通过。
- 两版 PowerShell 都以 `FullLanguage` 启动。Windows PowerShell 5.1 执行测试用的 `Add-Type` 返回 Win32 `1314`（`ERROR_PRIVILEGE_NOT_HELD`），PowerShell 7.7.0 的同一测试通过。5.1 的 `-File` 启动还受到本机脚本执行策略限制。用 `Start-Process` 将输出重定向到工作区文件时，5.1 返回 Win32 `5`（拒绝访问），7.7.0 写出了目标输出但返回的进程对象没有退出码。5.1 的部分本地化错误按 UTF-8 解码出现乱码，探针以错误编号核对。语言模式、执行策略、进程启动方式和 Windows 令牌权限需要分别记录。 [PowerShell 语言模式](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_language_modes) · [PowerShell 执行策略](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_execution_policies)
- 仅断开 IPC 并保持标准流打开时，等候 `500 ms` 后 helper、子进程和孙进程均仍存活。固定版本的 `wait()` 在继承路径调用同步 Win32 等待，阻塞期间 helper 无法及时执行 JavaScript `disconnect` 回调。直接终止 helper 后，Job 回收通过。阶段 2 的监督进程失联处理需要独立于 helper 的 JavaScript 事件循环。 [固定版本进程源码](https://unpkg.com/@deepseek-ai/dsh-win32-process@0.2.2-rc.5/src/process.ts)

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

### 阶段 1 验收记录

- CLI 解析并固定启动目录的真实路径。默认写入范围为 `workspace`，`--write-scope host` 显式授予本会话宿主权限。`/permissions workspace` 在界面本地收回授权，交互退出时等待执行会话清理。
- 使用假后端验证九个工具。覆盖等待窗口和硬超时、跨轮作业、取消和重复停止、宿主审批及撤销、UTF-8 输出分页、外部只读、二进制文件和补丁冲突。通过模拟模型请求验证工具接线和原有消息数组入口。 [执行会话](../src/agent/execution/session.ts) · [工具协议](../src/agent/tools/execution.ts)
- 当前 CLI 启动时没有可用的本地后端，工具注册表会省略本地工具。下一阶段通过后端接口接入 Windows 进程、路径和文件操作。 [后端接口](../src/agent/execution/types.ts)

## 阶段 2 · 实现 Windows 后端

### 工作区执行

1. 将 Windows 执行后端接入阶段 1 的平台无关接口与作业管理。将已授权的 shell 命令或源码映射为可信程序和参数，使用已解析的工作区根、实际权限、`cwd`、stdin 模式和取消信号。返回字节流、启动状态、退出和终止结果。未来 macOS、Linux 各自实现后端，初版对尚无可用后端的平台返回 `unavailable`。
2. 为每个工作区命令启动受信任的 Node helper。在 helper 创建 `AclSandbox` 时传入 `mode: "workspace-write"`、`writableDirs: [workspaceRoot]`、`writeSid: workspaceWriteSid(workspaceRoot)` 和 `tempDir: null`。将子进程 `TEMP` 和 `TMP` 放在同一工作区内的会话临时目录，预先检查实际路径并在退出后清理。由 helper 调用 `init()` 和 `spawn({ stdio: "inherit" })`，使父进程可边读边限制 stdout、stderr，用 DSH 的 kill-on-close Job 管理受限进程。
3. 先在可信进程中筛选环境变量，再启动 helper 和 PowerShell。保留运行工具所需的 Windows 环境（包括 `PATHEXT`）和工具路径，排除 Agent 网关、追踪及其他传给 Agent 的凭据。使用 Node 子进程 IPC 通道传递配置和真实启动状态，payload 只继承用于执行的标准流。监督进程失联的检测和 helper 的终止由独立于 helper JavaScript 事件循环的机制处理，helper 退出后由 Job 清理 payload。用绝对路径优先启动 `pwsh.exe`，不可用时选择 Windows PowerShell 5.1，关闭 profile。向模型和 TUI 提供实际方言。分别验证多行命令、Unicode 传输、PowerShell 命令和原生程序的退出码，以及 5.1 与 7 的脚本编码及链式语法差异。 [PowerShell CLI 方言](https://docs.pi.dev/latest/windows#let-the-model-use-powershell)
4. 在建立继承 ACE、Low 完整性和受限令牌后才运行命令。失败时报告 `unavailable` 或 `spawn_failed`，不启动宿主进程替代。工作区根需要是可由启动用户授权的本地 NTFS 目录。非所有者、卷根或其他无法安全授权的目录给出可定位的 `unavailable`。首次在当前 CLI 会话配置工作区权限前，TUI 显示工作区实际路径和将要建立的常驻 ACE 及 Low 标签。退出时释放令牌及会话资源，常驻授权不会随进程退出拆除。声明并验证 NTFS 硬链接共享对象的边界，覆盖常见 `pnpm` 依赖形式。文件 ACL 约束写入和删除，读取、联网及 `.env` 文件可见性需要独立边界。 [DSH Windows ACL 机制与边界](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/sandbox/sandbox-windows-acl/README.zh.md)

### 宿主管道与交互终端

- Windows x64 发布包包含自有 Win32 helper。可信 launcher 在创建时通过 Job 属性绑定目标，确保目标运行前就置于受管理的进程树内。Job 禁止 breakaway，使用独占的 kill-on-close 句柄。helper 监控监督进程和取消通知，在正常结束、取消、硬超时和监督进程退出时关闭 Job。普通宿主执行使用管道。宿主 PTY 由 `node-pty` 创建 ConPTY 并只启动该可信 launcher，launcher 再在 Job 内启动目标程序。管理员提升交给 Windows 与用户。 [Job Objects](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects) · [ConPTY](https://learn.microsoft.com/en-us/windows/console/creating-a-pseudoconsole-session) · [node-pty 的权限模型](https://github.com/microsoft/node-pty#security)
- 控制通道和终端 stdin 明确分离。命令、参数、有效权限及启动信号由受信任的 supervisor 传入。终端输出、模型文本与子进程不能替代控制消息。验证 UI、Node 和 helper 分别异常退出时能终止孙进程。完整安装产物通过进程测试后，才发布 `inputMode: "pty"` 能力。

### 阶段 2 验收记录

- Windows x64 交互入口已接入真实后端。受限进程沿用 `AclSandbox@0.2.2-rc.5`，监督进程持有外层 kill-on-close Job。实测工作区文件可创建、修改、重命名和删除，独立的外部哨兵写入被拒绝。Unicode 输入输出、非零退出码、持续排空和 helper 或监督进程异常退出后的子孙回收均通过。
- 宿主管道由 Win32 launcher 在创建目标时绑定 Job。随包 ConPTY 在内部夹具中验证了输入、输出和退出。CLI 在阶段 4 的安装产物验收后开放 PTY。
- 原生文件工具核验已打开的 Win32 句柄。实测外部只读、目录和文本分页、字面量搜索、二进制识别、补丁冲突及重解析点拒绝。工作区补丁由受限 worker 应用。
- 同卷硬链接夹具通过两条路径指向同一个 NTFS 对象。ACL 和 Low 标签附在对象上，预存别名会共用写入授权。结构化补丁拒绝就地覆盖有多个链接的文件。受限 shell 仍保留这个上游边界，Nano 和 Node 应安装在工作区之外。
- Windows 11 x64 上使用项目 Node `26.15.0`，实际执行了 15 项原生测试。额外复验的子进程使用 Medium 完整性、未提升、Administrators 组仅用于拒绝的过滤令牌，15 项通过。验证工具的自动策略拦截了创建临时标准账户的命令，独立普通账户验收仍待完成。过滤令牌沿用内置管理员身份，并在令牌内恢复了用户自己的默认对象访问权限。
- 两种 PowerShell 方言均传输多行脚本和 Unicode 并回传原生退出码 `19`。`&&` 在 PowerShell 7 执行后续语句，Windows PowerShell 5.1 返回错误。已检查 `pnpm pack` 产物包含预编译 launcher 和三个运行 worker，并在干净目录安装了该包。
- 正常完成、硬超时和会话关闭会清理操作临时目录。系统强制终止监督 Node 时，Windows Job 接管进程树回收，已经写入磁盘的临时文件可能保留。

## 阶段 3 · 权限流程与 OpenTUI

### 审批

工作区默认直接执行授权范围内的命令。全局安装、修改工作区外的文件或需要 PTY 时，可明确请求宿主执行。终端展示完整命令或补丁、工作目录、范围与理由，并由用户选择拒绝、仅本次或本会话剩余时间。拒绝作为显式工具结果返回，等待中按 Esc 按本轮取消处理。默认选中拒绝，审批等待时屏蔽会话输入和终端透传。一次批准只消费一次，目标参数发生变化就生成新的请求。

Node 持有审批请求，绑定会话、活动轮、工具调用和准备启动的不可变命令。状态由 `pending` 转为 `approved`、`denied` 或 `cancelled`，同一个请求只结算一次。每次启动前再次检查取消信号和当前权限时效。并发工具调用的审批依次显示，延迟或重复的按键与旧审批 ID 无法批准新请求。仅本次批准启动的宿主作业允许查看输出和停止，模型非空 `writeStdin` 需单独审批。本会话批准允许后续宿主调用，直到显式撤销、CLI 退出或会话丢失。

`/permissions workspace` 在一次状态更新中撤销宿主授权并使旧权限版本失效，立即拒绝新宿主启动与输入，再取消等待中的宿主审批和未启动的命令，最后停止本会话尚在运行的宿主进程树。已经在工作区后端运行的命令继续。TUI 显示收回与进程回收结果。对包含多个步骤的复合命令，先前工作区执行可能已经写入文件，改用宿主执行需要检查前一次输出和影响，不能因任意失败静默重放整段命令。

### 界面

1. 由 [TypeScript 控制器](../src/ui/controller.ts) 管理会话所有权、运行选项、Laminar 关联、停止逻辑和输入历史。保留 `runAgent` 的文本增量、工具调用、工具结果和取消回调。控制器管理权限与作业，渲染器订阅状态。OpenTUI 和 Agent 在同一 Node 进程内协作。
2. 使用 `@opentui/core` 的单一全屏渲染器，显示工作区和实际权限、可滚动对话、可折叠工具输出、活动作业及编辑区。保留输入历史、长文本粘贴、Unicode 宽度与光标处理、窗口 resize 和 token 用量。退出时销毁渲染器并恢复终端。全屏模式采用应用内滚动，退出后外层终端恢复原屏幕。 [OpenTUI Renderer](https://opentui.com/docs/core-concepts/renderer/)
3. 使用 `EmbeddedTerminalRenderable` 展示已授权的宿主 ConPTY。`node-pty` 输出写入终端组件，组件编码的键盘与粘贴发送给对应作业，布局变更同步到 PTY。终端自动响应走限定的 PTY 传输通道。用户用显式焦点切换在终端和对话间移动，审批与应用关闭快捷键先于终端处理。宿主权限撤销时清空与已停作业关联的输入和聚焦状态。 [OpenTUI 嵌入终端及 I/O](https://opentui.com/docs/components/embedded-terminal/)
4. 验收新界面的正常、取消和退出路径后，移除 Ink、`ink-spinner`、React、相关类型和旧 JSX 界面，保留 `tsx` 源码运行与 Node 测试。保持输入历史内容与已存在文件兼容。把新增进程控制状态、审批记录和其他可信诊断留在会话或 Agent 管理的目录内，避免用工作区内可编辑文件作为授权来源。

### 阶段 3 验收记录

- Windows x64 使用项目 Node `26.15.0`、`@opentui/core@0.9.17` 和随 `node-pty@1.1.0` 提供的 ConPTY。从临时工作区启动真实 CLI，使用回环模型服务触发宿主审批。在强制关闭 FFI 的父进程下验证了自动重启，随后验证默认拒绝、Esc 取消本轮、仅本次批准、F6 切换焦点、PTY 原样收发输入、撤权后 PID 退出和 Ctrl+C 恢复外层终端。独立 ConPTY 测试验证了 `64 × 21` 尺寸同步。
- 渲染器测试覆盖审批画面与按键绑定、审批期间粘贴隔离、多行与 Unicode 输入、输入历史、工具折叠和窗口尺寸变化。CLI 继续使用原有输入历史格式。 [审批与界面测试](../src/ui/terminal.test.ts) · [真实 ConPTY 测试](../src/ui/terminal.integration.test.ts)
- Windows 源码入口可测试嵌入式 PTY。编译入口在申请宿主权限前返回 PTY 不可用，开放条件见阶段 4 发布验收。
- `pnpm test` 通过 113 项，`pnpm check` 和 `pnpm build` 通过。Windows 压缩包包含 OpenTUI 入口与 x64 启动器，干净目录以 `--ignore-scripts` 安装后通过 `--help` 烟测。

## 阶段 4 · 迁移评估和检查发布产物

### 评估与历史兼容

- 单轮评估告知模型新工具及相应选择标准，工具定义不接真实 `execute`。文件读取、搜索、补丁、执行测试与纯问答分别按新 schema 评分。多轮评估给新文件工具和执行工具接同一内存工作区及模拟作业，保留操作顺序、等价路径、失败后重试、重复调用及 `maxSteps` 的断言。既有数据中预填的 `runCommand`、工具调用 ID、历史文本和报告继续作为原始材料读取。当前评估新增或迁移用例时保留稳定 `taskId` 和可追溯的预期语义，标注评分契约改变的版本。 [单轮评估工具](../src/eval/single/tools.ts) · [多轮评估执行器](../src/eval/multi/executor.ts)
- 新结果以有界结构化输出进入 `SessionHistory`，保留退出状态与 `toolCallId` 配对。临时预览只供 TUI，中间输出不为模型生成新的工具结果。现有 `searchHistory` 和 `readHistoryItem` 继续读取旧文字、JSON 与错误记录，压缩后通过原记录 ID 回查。轮次仅在最终答复成功时提交对话历史。作业日志按 `sessionId` 保留在本次 CLI 会话内，已交回的作业在下轮仍可查。对话记录原样保留，任务日志无需倒写到已成功提交的过去轮次。 [会话历史](../src/agent/context/sessionHistory.ts) · [历史工具](../src/agent/tools/history.ts)
- 本地执行输出会进入必要的模型请求。更新 Laminar 记录策略与文档，避免把 shell 原始输出、审批原文或宿主凭据额外上报为工具追踪。保持关闭追踪时无追踪网络请求。现有模型网关与网页搜索配置按各自入口处理。

### 端到端验收（E2E）

- **安装产物**。在 Windows x64 上构建 `.tgz`，用普通账户安装到干净目录，从安装生成的 `nano-cli-agent` 命令启动实际 TUI。复用阶段 3 的回环模型夹具，使工具选择及参数可重复，并使用真实 PowerShell、AclSandbox 和 ConPTY。默认 `workspace` 下验证命令结果、区内写入成功、区外写入被拒绝，并核对区外哨兵文件。再验证宿主审批的拒绝与批准、PTY 输入输出、撤权后进程退出，以及关闭应用恢复外层终端。CI 暂停期间在本地运行 `pnpm test:package:windows`。 [现有源码入口端到端测试](../src/ui/terminal.integration.test.ts)
- **F5 自开发**。在独立的 Nano 源码检出中按 F5。启动任务自动准备仓库外的运行副本和 pnpm 管理的 Node 26，以源码根目录和默认 `workspace` 权限启动。让 Nano 修改检出中的一处源码并运行相关测试，核对实际文件变更与测试退出码。停止后再次按 F5，确认新构建加载了改动，并在仓库中的 TypeScript 源码命中断点。在真实 VS Code 中完成这条验收路径。

### 发布验收

| 环节 | 必须通过的验证 |
| --- | --- |
| TypeScript 单测 | CLI 参数和启动目录，工具 schema，等待与硬超时的差别，输出分页和 Unicode，作业跨轮，旧日志检索，一次性审批、两条并发申请、拒绝和取消竞态，撤销后的新调用拒绝及结果。 |
| Windows 进程与 ACL | 在普通账户的本地 NTFS 临时目录运行真实夹具。工作区内创建、修改、重命名及删除成功，验证工作区之外的哨兵保持完整，覆盖绝对路径、链接和目录重解析点。记录硬链接共享对象的已知边界，通过批准的宿主夹具验证单次例外及权限回收。验证退出码、输出持续排空、超时、关闭应用及监督进程异常退出都能回收受管理的子孙进程。 |
| OpenTUI 和 ConPTY | 用测试渲染器和实际终端检查窄屏、中文和表情宽度、快速流式更新、输入历史、粘贴、resize、焦点、审批期间的输入独占、ANSI 安全、正常退出和错误恢复。用本地模拟模型走起一个经授权的 PTY，发送输入、读取结果并撤销权限。 |
| 打包和安装 | 在 Windows x64 CI 预构建 Win32 helper，随 `dist` 和生产依赖打包。安装后按实际 npm bin 启动，验证 FFI、对应 DLL、`koffi`、`node-pty` 和 helper 能在无源码、无开发依赖及无编译工具的环境加载。验证 `pnpm start` 的源码入口及发布入口。初版只把实测通过的平台发布为本地执行可用。 |

### 阶段 4 实施与验收记录

- 评估切换到 `selection-v3` 和 `multiturn-v5`，保留原用例 ID 和旧对话中的 `runCommand` 调用及结果。模拟用例覆盖文件读取、搜索、补丁和测试失败后重试。安装包携带两套评估输入。交互追踪仅上报模型步骤统计和会话元数据，工具输出仍进入模型所需的上下文。追踪回归使用内存处理器核对实际 span。
- 本机 Windows x64 和 VS Code `1.148.0` 上，在同一个独立 Nano 源码检出中验证了默认 `workspace` 下的真实补丁和定向测试。重新启动「调试 Nano CLI Agent（本地执行）」后，调试器命中检出中的 `src/cli.ts` 断点，确认仓库外的 Node `26.15.0` 加载了包含实际改动的新构建。AclSandbox 在本机拒绝 Node 默认测试模式派生的 IPC 子进程，定向测试使用 `--test-isolation=none` 后通过。
- 2026-12-10 在本机 Windows x64 临时普通账户上运行 `pnpm test:package:windows --require-standard-account`。先验证候选包，再从常规 `pnpm pack` 产物的干净安装复跑，均通过 1 项且无跳过。实际安装命令覆盖了区内写入、区外拒绝、宿主审批、PTY 输入输出、撤权后进程退出和终端恢复。独立安装使用单独的 Node `26.15.0` 文件，避免继承 pnpm 缓存硬链接的 Low 完整性标签。Windows x64 正式构建已开放经宿主授权的 PTY，验收器直接测试常规打包产物。 [Windows 发布验收工作流（暂停）](../.github/workflows/windows-package-e2e.yml.disabled)
- 完整源码在普通账户的独立目录通过 `pnpm build` 和全部 116 项 `pnpm test`，其中 Windows 原生测试均实际运行。开发工作区的 `pnpm check` 和 `pnpm build` 通过。

依次运行相关 `node --test` 用例和受影响文件的 ESLint，再运行 `pnpm test`、`pnpm check`、`pnpm build` 及 Windows 打包验收。外部模型与 Laminar 评估仅在具备配置并需要比较模型选择时执行。核对 [README.md](../README.md) 和适用的配置示例中 Node 版本、PowerShell 方言、权限参数、作业控制、Windows 边界和故障说明。当前已通过的会话、评估和 Ink 兼容性用例是迁移基线，原生后端、新终端与发布包需要各自的真实验证。
