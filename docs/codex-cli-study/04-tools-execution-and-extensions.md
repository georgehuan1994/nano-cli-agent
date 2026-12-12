# 工具、执行环境与扩展

[研究报告](../codex-cli-research.md) · [模块总表](06-module-index.md) · [Nano 采用建议](../codex-cli-nano-adoption.md)

源码引用使用 Codex 检出 `68a2a735ea` 的仓库相对路径。本章以文件编辑和命令执行作纵向追踪，辅以工具、Skill、权限和环境模块的边界。后台、远端及实验性路径的可用性取决于配置和相应运行环境。

## 从模型提出操作，到客户端显示动作

| 环节 | 实现与责任 | 对质量的影响 |
| --- | --- | --- |
| 可见能力与参数 | 工具集合和 schema 由能力、配置和运行环境决定。共享 `tools` crate 提供协议适配、发现和执行合同，Core 仍拥有具体注册、路由与运行。 | 模型按实际给出的工具选择动作。共用外部合同可减少 MCP、动态工具与原生工具各自定义相同语义。参见 `codex-rs/tools/README.md:3`、`codex-rs/core/src/tools/router.rs:301`。 |
| 调度与归属 | 同一工具调用有专用标识。运行时登记调用和取消责任，再在预算、就绪性和并发许可通过后派发。 | 去重、取消和诊断可定位到一个操作。预算检查覆盖等待前后，降低排队请求晚到仍执行的概率。参见 `codex-rs/core/src/tools/parallel.rs:309`、`:329`、`:364`。 |
| 并行与互斥 | 运行时声明可并行时用共享锁，否则用独占锁。等待就绪与锁允许取消，执行中按 handler 语义结算。 | 这是互斥机制。由于等待就绪和调度本身也会影响入场顺序，Nano 的“同批读写按模型顺序”依然需要显式测试。参见 `codex-rs/core/src/tools/registry.rs:789`、`codex-rs/core/src/tools/parallel.rs:336`、`:440`。 |
| 审批与平台执行 | `ToolOrchestrator` 综合当前审批策略、文件系统权限和工具要求，选择执行后端并跟踪结果。如果需要改变权限，审查绑定具体的新尝试。 | 用户可看到当前动作的状态以及拒绝或取消，审批与执行须保持一致。参见 `codex-rs/core/src/tools/orchestrator.rs:112`、`:155`。 |
| 模型、UI 和记录 | 事件层构造有身份的 command 或 file item，提供真实退出码、状态和结果。模型反馈单独做长度控制，界面从领域事件投影。 | 能同时支持短摘要、展开证据和恢复。相同真实状态可在 TUI、JSONL 和协议客户端中呈现不同密度。参见 `codex-rs/core/src/tools/events.rs:198`、`:393`、`:571`。 |

### 补丁轨迹的三个证据层

| 数据 | 来源与生效时间 | 实际用途 |
| --- | --- | --- |
| 模型正在提议的变更 | `ApplyPatchArgumentDiffConsumer` 增量解析参数，把已经成形的 hunks 转成更新事件。模型还可以继续补齐、停止或输出解析失败。 | 给用户提供即时进度。Nano 若引入此预览，应标明提议、待审批或正在应用。参见 `codex-rs/core/src/tools/handlers/apply_patch.rs:89`、`:114`、`codex-rs/apply-patch/src/streaming_parser.rs:139`。 |
| 一次操作实际落盘的变化 | Core 根据当前工作目录和文件内容准备补丁，经权限与运行时执行，把实际 `AppliedPatchDelta` 带回。错误结构仍可携带已经落盘的部分。 | 用于每条操作的已编辑、失败、拒绝或部分应用状态。参见 `codex-rs/core/src/tools/handlers/apply_patch.rs:603`、`:677`、`codex-rs/apply-patch/src/lib.rs:215`、`:282`。 |
| 本轮累计的净变更 | `TurnDiffTracker` 收取实际变更，计算整轮统一差异。合并后的净变化可以为空，还需要发空差异清掉客户端已有结果。 | 回答这一轮总共改了什么。用户工作区的 Git 差异另有范围和生命周期。参见 `codex-rs/core/src/turn_diff_tracker.rs:56`、`:144`、`codex-rs/core/src/tools/events.rs:630`、`:771`。 |

`apply-patch` 将解析、定位与替换、读写文件和统一 diff 生成分层。统一 diff 可由读到的原内容和计算出的新内容生成，同时记录文件新增、修改、移动、删除。失败前的实际变化可以继续进入轮次净 diff。这里最值得 Nano 借鉴的是给提议、执行结果和累计变化各自的身份与状态。Nano 现有补丁执行已经记录已应用路径和冲突，还可用当前工作树的 Git 差异审阅。让内联视图显示操作在当时实际做了什么，需要记录当次差异或带内容版本的证据引用。参见 `codex-rs/apply-patch/src/file_update.rs:25`、`:185`、`codex-rs/core/src/tools/events.rs:430`，Nano `src/agent/sessions/review.ts:202`、`src/agent/sessions/worktreeReview.ts:30`。

### 命令怎样成为验证收据

`unified_exec` 有执行、写入 stdin、等待输出和回收进程的独立阶段。流程可先返回有身份的活动进程，再从后续读取拿到更多输出及退出结果。exec-server 的协议进一步区分输出、进程退出和通道关闭，给文件系统与环境选择提供共享接口。响应内容、最终输出、生命周期和用户看到的命令行可分别投影。参见 `codex-rs/core/src/unified_exec/process_manager.rs:509`、`:1008`、`:1710`、`codex-rs/exec-server/README.md:198`、`:413`。

对 Nano 来说，一个命令先返回作业 ID 时应显示运行中，终态必须由同一作业的结算驱动。退出码为零仅能证明该命令成功退出。如果末段输出声称执行了 15 项检查，可以引用该输出。若脚本没有报告检查数量，UI 可显示命令、退出码、耗时和可展开输出。这使工具记录能成为用户的验收证据。

## 执行、文件与工作区模块

| 模块 | 职责、边界与代价 |
| --- | --- |
| `codex-rs/tools`、`core/src/tools` | `ToolDefinition`、schema、MCP 适配和发现是可复用库的重点。Core 保留当前轮次的 registry、router、runtime、orchestrator、hooks、事件与失败映射。两层并存体现迁移成本，抽共享接口时宜以实际第二调用方为依据。参见 `codex-rs/tools/README.md:12`、`:44`、`codex-rs/core/src/tools/router.rs:446`。 |
| `codex-rs/apply-patch`、`file-system`、`environment-id` | 补丁的解析和应用使用环境相关的文件系统合同，环境 ID 单独携带，远端执行可复用路径和权限的上层表示。路径归属需要通过当前环境解析。参见 `codex-rs/apply-patch/src/parser.rs:66`、`codex-rs/file-system/src/environment_accessor.rs:31`、`:182`。 |
| `codex-rs/file-search`、`file-watcher` | 文件选择的索引、查询、取消与结果排序，与可订阅的节流和去抖文件变化分层。适合快速打开和刷新文件目录，文件内容查询仍由相应工具承担。参见 `codex-rs/file-search/src/lib.rs:159`、`:342`、`codex-rs/file-watcher/src/lib.rs:225`、`:300`。 |
| `codex-rs/worktree`、`git-utils`、`ext/git-attribution` | 创建、列出、绑定线程、移除托管 Git worktree。工作区差异读取、Git 应用上下文、归因扩展分别有调用面。并行修改和清理需要保持各自工作区的所有权。参见 `codex-rs/worktree/src/lib.rs:62`、`:274`、`codex-rs/git-utils/src/lib.rs`、`codex-rs/ext/git-attribution/src/lib.rs`。 |
| `codex-rs/exec-server`、`exec-server-protocol`、`exec-server-cli` 及测试支持 | 把进程、文件系统、能力发现及环境启动投影为独立 RPC。CLI 为执行服务器入口。该设计适合执行机与接口进程不同的产品，带来独立的认证、连接、进程收尾和订阅恢复面。参见 `codex-rs/exec-server/README.md:43`、`:198`、`:470`。 |
| `codex-rs/shell-command`、`utils/pty`、`utils/process`、`arg0` | 提供 shell 命令表示、PTY 和子进程处理、二进制别名分流等基础。PTY、后台输出和父进程退出都需要实际操作系统回归。参见各模块 Cargo 入口和 `codex-rs/core/src/unified_exec/process_manager.rs:1913`。 |
| `codex-rs/execpolicy`、`execpolicy-rules`、`sandboxing` | 规则解析、评估结果和平台执行策略分层。策略表示要能解释所用权限，最终权能仍由执行后端约束。参见 `codex-rs/execpolicy/src/lib.rs:1`、`codex-rs/sandboxing/src/manager.rs:51`、`:192`。 |
| `codex-rs/bwrap`、`linux-sandbox`、`mxc-sandbox`、`windows-sandbox-rs`、`windows-sandbox-service`、`process-hardening` | Linux helper、Windows 环境和服务、进程启动时的约束各有职责。macOS 规则由 `sandboxing` 的 Seatbelt 适配承担。静态源码只能核对装配边界，发行、权限和清理必须在目标平台验收。参见 `codex-rs/linux-sandbox/README.md`、`codex-rs/mxc-sandbox/README.md`、`codex-rs/sandboxing/src/seatbelt.rs`。 |
| `codex-rs/network-policy-types`、`network-proxy`、`tcp-tunnel`、`utils/sandbox-summary`、`utils/approval-presets` | 网络策略合同与执行、传输设施、权限摘要和预设。网络可用性、工作树写权限和用户审批应分别给出清楚的状态与失败边界。参见 `codex-rs/network-proxy/README.md`、`codex-rs/tcp-tunnel/README.md`、`codex-rs/core/src/tools/orchestrator.rs:61`。 |
| `codex-rs/guardian-context`、`ext/guardian-reviewer`、`ext/guardian-v2`、`ext/guardian-v3` | 审批证据表示和不同版本的审批复核接线。同步判断和异步汇总对延迟、上下文边界和误判处置有不同要求。这条路径和产品功能实现后的代码审阅有独立的职责。参见 `codex-rs/ext/extension-api/src/contributors.rs:545`、`codex-rs/ext/guardian-v2/src/lib.rs`、`codex-rs/ext/guardian-v3/src/lib.rs`。 |

## Skill、插件与运行时代码

### 扩展接点有明确的阶段和所有者

`extension-api` 把线程、轮次、工具、上下文、配置、审批和用量等贡献点定义成不同 trait。注册表组装装配结果，线程隔离决定哪些扩展状态在切换、继续或并发线程时重用。一些扩展贡献工具，有些只贡献信息或事件。对项目级扩展最重要的边界是说明来源、限制副作用、区分一次轮次的生命周期和可持久化状态。参见 `codex-rs/ext/extension-api/src/contributors.rs:129`、`:180`、`:238`、`:430`、`:468`、`codex-rs/ext/extension-api/src/registry.rs:178`。

`skills` 提供解析、元数据、选择、提及和工作流类型，`ext/skills` 按宿主、执行环境和云 provider 组织目录与准备阶段。模型可见目录受预算约束，并有按变更补目录的路径。显式或隐式调用走各自入口，相关正文或读取工具再进入会话。目录可见性与实际正文读取分两步，有助于控制输入和解释为什么某个 Skill 生效。Nano 的 M4 可先支持明确调用、可见来源、当时版本和独立权限。远端目录、自动匹配和动态增量适合分别测试。参见 `codex-rs/skills/src/lib.rs`、`codex-rs/ext/skills/src/preparation.rs:25`、`codex-rs/ext/skills/src/extension.rs:192`、`codex-rs/ext/skills/src/prompt_catalog/budget.rs`、`codex-rs/ext/skills/src/invocation.rs:49`。

| 扩展模块 | 可见行为与边界 |
| --- | --- |
| `codex-rs/plugin`、`plugin-archive-verification`、`core-plugins`、`core-plugin-common`、`utils/plugins` | 清单、版本与来源、能力 summary、安装和验证分层。Skill、MCP、连接和 Hook 可能来自同一插件，却各有装配生命周期。参见 `codex-rs/plugin/src/lib.rs:55`、`:66`、`codex-rs/plugin-archive-verification/src/lib.rs:9`、`codex-rs/core-plugins/src/lib.rs`。 |
| `codex-rs/plugin-host` | 管理独立插件进程、消息分帧、启动与关闭。失败隔离有代价，需要管理启动期限、输出及进程收尾。参见 `codex-rs/plugin-host/src/process.rs:116`、`:236`。 |
| `codex-rs/rmcp-client`、`codex-mcp`、`ext/mcp`、`connectors`、`ext/connectors` | MCP 客户端连接外部 server，Codex MCP server 提供另一入口，扩展层贡献连接和核心可见工具。工具数量多时的 schema 传输和发现成本可单独衡量。参见 `codex-rs/codex-mcp/README.md`、`codex-rs/ext/mcp/src/lib.rs`、`codex-rs/ext/connectors/src/plugin_app.rs`。 |
| `codex-rs/hooks` | 钩子事件和命令执行合同。作用范围包括交互和工具关键阶段。工作区自带脚本涉及独立授权和影响范围，用户手动选中的验证预设更适合作为 Nano 首个用例。参见 `codex-rs/hooks/src/lib.rs`、`codex-rs/core/src/tools/lifecycle.rs`。 |
| `codex-rs/ext/items`、`ext/image-generation`、`ext/web-search` | 可扩展条目、图像、网页搜索等能力各自提供事件和输出表示，供模型与界面共同消费。引用和产物保留来源，访问取决于外部服务与可用工具。参见 `codex-rs/ext/items/src/lib.rs:35`、`codex-rs/ext/web-search/src/extension.rs`、`codex-rs/ext/image-generation/src/lib.rs`。 |
| `codex-rs/ext/goal`、`ext/queue`、`ext/history-notes`、`ext/memories`、`memories/read`、`memories/write` | 目标持久、用户输入排队、记录回查和记忆读写各有生命周期。当前用户明确的工作目标与长期偏好分开保存。队列以工作项入队、交付和恢复状态管理。参见 `codex-rs/ext/queue/src/service.rs:42`、`:104`、`codex-rs/ext/history-notes/src/lib.rs`、`codex-rs/memories/README.md`。 |
| `codex-rs/message-board`、`message-board-mcp`、`agent-message-board-client`、`agent-message-board-host`、`ext/agent-message-board` | 消息板用明确的生产者、消费者和承载会话记录多 Agent 协作。独立消息路径便于观测，仍需去重、取消、来源和临时状态边界。参见 `codex-rs/message-board-mcp/README.md`、`codex-rs/ext/agent-message-board/README.md`。 |
| `codex-rs/ext/multi-env-copy-file`、`external-agent-migration` | 分别服务于受控的跨环境文件操作和外部 Agent 配置迁移。有必要保留来源路径、目标环境、相应用户确认及失败状态。参见 `codex-rs/ext/multi-env-copy-file/src/lib.rs`、`codex-rs/external-agent-migration/src/lib.rs`。 |
| `codex-rs/code-mode`、`code-mode-host`、`code-mode-protocol`、`code-mode-runtime`、`v8-poc` | Code Mode 将可见工具整理为运行时代码可调用的合同，宿主管理连接和并发容量，runtime 提供 V8 运行与 UI 相关受限路径。可以把多步小查询组织成一次代码执行，代价是脚本流、子工具权限、取消和结果溯源更难。快照包含多种独立 feature。参见 `codex-rs/code-mode/src/lib.rs:5`、`codex-rs/code-mode-host/src/lib.rs:37`、`codex-rs/code-mode-runtime/src/lib.rs:11`、`codex-rs/features/src/lib.rs:1478`。 |

## Nano 优先采用的边界

1. 在现有运行时上统一工具调用 ID、项目路径与状态，公开的投影分别面向工具时间线、恢复和 M4。提议预览从内存进入 UI，实际应用证据始终由执行与日志确认。
2. 在现有后端保留强校验和审批。先解决确定性读写顺序和结果去重，再细化失败类型、部分成功及净差异。用同批读写、等待取消、外部文件变化和跨进程恢复夹具验收。
3. 先交付明确调用的验证 Skill 和独立审查试点。动态工具发现、远端执行、扩展注册大框架和 Code Mode 由实际使用量、成本与权限复杂度决定优先级。

现有源码测试可以定位预期行为，例如分片流式补丁、拒绝或取消、净零差异、exec-server 的输出与终态、Skill 目录变更。本文据测试源和断言核对设计，本次未运行 Codex 的 Rust 测试。
