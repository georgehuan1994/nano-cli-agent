# 03 核心运行时、模型请求与会话状态

[研究总览](../codex-cli-research.md) · [模块索引](06-module-index.md)

## 研究边界

本章以本机 Codex 提交 `68a2a735ea` 为准，按 Rust 工作区的 crate、公开入口、核心状态和调用链核对。路径均相对于 Codex 仓库，标记为 Nano 的路径相对于 Nano 仓库。本文报告源码、测试用例和快照表达的设计。未运行 Codex 远端鉴权、模型推理或全工作区测试，无法由门控分支推断某个发行包的默认行为。

最有迁移价值的是把一次轮次分成输入确认、模型请求、工具操作、状态提交和 UI 投影五个阶段。每个阶段保留独立的身份与终态后，用户看到的步骤可以追溯到实际事件，重启后也能分清已完成操作、尚未消费的输入和待核对的工作区状态。Nano 已有 `SessionRuntime`、历史和执行收据，可以从明确这些合同开始。来源见 `codex-rs/core/src/session/mod.rs:1391`、`codex-rs/protocol/src/protocol.rs:1525`、Nano `src/agent/sessions/runtime.ts:152`。

## 从一条指令到一次完成的轮次

| 层 | 执行路径与作用 | 源码定位 |
| --- | --- | --- |
| 入口与线程 | 公共 `core-api` 暴露 `ThreadManager`、`CodexThread` 和线程存储接口。管理器启动、恢复、从历史派生线程并管理关闭，客户端持有线程句柄。`StartThreadOptions` 可携带指令来源、执行环境、历史与其他线程级选择。 | `codex-rs/core-api/src/lib.rs:1`、`codex-rs/core-api/src/lib.rs:65`、`codex-rs/core/src/thread_manager.rs:419`、`codex-rs/core/src/thread_manager.rs:1555`、`codex-rs/core/src/thread_manager.rs:1769`、`codex-rs/core/src/thread_manager.rs:2006` |
| 轮次的接受 | `CodexThread` 提供按空闲状态启动、启动或转向、只转向、恢复与挂起的方法。请求与结果类型中的 `expected_turn_id`、`Started`、`Steered`、`NotSubmitted` 允许调用方得到明确裁决。切模型、结构化输出和执行环境等参数也受开始或转向语义约束。 | `codex-rs/core/src/codex_thread.rs:677`、`codex-rs/core/src/codex_thread.rs:778`、`codex-rs/core/src/codex_thread.rs:876`、`codex-rs/protocol/src/turn_input.rs:258`、`codex-rs/protocol/src/turn_input.rs:329` |
| 任务与上下文 | `SessionIo` 维护提交与事件通道，任务层登记轮次开始、驱动任务、取消与完成。`TurnContext` 保存环境和初始有效设置，另存供后续步骤使用的设置。`run_turn` 在开始采样前处理待输入、Hook、工具准备和必要压缩。在这些阶段之间允许等待与中断。 | `codex-rs/core/src/session/mod.rs:497`、`codex-rs/core/src/session/mod.rs:1391`、`codex-rs/core/src/session/turn_context.rs:382`、`codex-rs/core/src/tasks/mod.rs:210`、`codex-rs/core/src/tasks/mod.rs:327`、`codex-rs/core/src/session/turn.rs:234` |
| 采样循环 | 当前历史先投影成模型输入，按能力裁剪媒体和工具，再由 `build_prompt` 组装基础指令、工具、输出 schema 和输入。消化一批模型事件、等待工具结果及相应输入后，循环按模型续接需求、待处理用户输入和 Stop Hook 决定是否进入下一步。 | `codex-rs/core/src/session/turn.rs:568`、`codex-rs/core/src/session/turn.rs:761`、`codex-rs/core/src/session/turn.rs:895`、`codex-rs/core/src/session/turn.rs:2126`、`codex-rs/core/src/session/turn.rs:2277` |
| 完成与投影 | transport 的 `ResponseEvent`、模型历史的 `ResponseItem`、语义内容的 `TurnItem` 和对外 `EventMsg` 分工清楚。输出流在未收到 `response.completed` 时关闭会进入错误处理。完整结算由任务层发送，并由会话层选择记录与投递。Core 的 lint 禁止直接写 stdout/stderr，展示职责交给客户端和 tracing。 | `codex-rs/codex-api/src/lib.rs:31`、`codex-rs/protocol/src/models.rs:1147`、`codex-rs/protocol/src/items.rs:60`、`codex-rs/protocol/src/protocol.rs:1543`、`codex-rs/core/src/session/turn.rs:3553`、`codex-rs/core/src/session/turn.rs:3942`、`codex-rs/core/src/session/mod.rs:2945`、`codex-rs/core/src/lib.rs:3` |

例如，模型提交一次编辑，执行层先产生工具的开始、输出或错误和最后结果。后续采样可以读到经过裁剪的工具数据，界面可以按 `TurnItem` 生命周期更新原有步骤。用户此时补充约束，调用方根据返回的转向结果确认它归属哪轮。进程重启后，历史恢复读取已记录的轮次、上下文和工具结果，界面应标出断点与未确认状态。对工作树的判断仍使用实际文件和执行回执。来源见 `codex-rs/core/src/session/turn.rs:1215`、`codex-rs/core/src/session/mod.rs:6625`、`codex-rs/core/src/session/rollout_reconstruction.rs:226`。

### 并发、转向和失败的边界

- **输入进入轮次前可确认。** `TurnInputMode` 区分启动、转向和空闲才能启动。`TurnInputSubmission` 记录是否应用请求设置以及归属轮次。启动阻塞期间先保留输入，采样前准备历史并确认被采样的增量。Nano 可先把输入认领结果写入同一事件流，再为“插入当前轮次”和“排队下一轮”分别实现 UI。来源见 `codex-rs/protocol/src/turn_input.rs:258`、`codex-rs/protocol/src/turn_input.rs:336`、`codex-rs/core/src/session/turn.rs:178`、`codex-rs/core/src/context_manager/sampling.rs:13`。
- **可见输出、模型完成和工具完成各有判定。** 文本增量参与实时展示，`response.completed` 才提供正常采样结束的证据，轮次还需判断工具续接、用户输入与 Hook。未完成响应可以单独记录网关提供的用量。Nano 应在 SSE 用例中同时断言可见片段、一次终态提交及失败后的工具副作用记录。来源见 `codex-rs/core/src/session/turn.rs:3553`、`codex-rs/core/src/session/turn.rs:3942`、`codex-rs/core/src/session/turn.rs:4220`。
- **重试按责任分层。** 低层处理请求连接和传输，主循环按流错误、服务端退避、模型事件、实时输入与取消决定后续行为。`run_sampling_request` 把输入转向抢占传给重试判断。Nano 可把“尝试连接”“收到响应”“模型结束”“本地操作已经执行”分别度量。一个开销报表要能分清逻辑模型步、实际发出的请求、摘要及维护任务。来源见 `codex-rs/codex-client/src/lib.rs:9`、`codex-rs/core/src/session/turn.rs:2230`、`codex-rs/core/src/session/turn.rs:2406`、`codex-rs/core/src/session/turn.rs:2440`。
- **Plan 的增量依赖单独状态。** Plan 模式会识别流中的计划块，延迟或分开其普通助手文本，独立提交计划条目。普通用户可见文字、计划与执行权限具有各自的合同。Nano 的计划文本可使用同一来源发出 `Plan` 项目，并在审批与实际开始执行处记录单独事件。来源见 `codex-rs/core/src/session/turn.rs:2643`、`codex-rs/core/src/session/turn.rs:2721`、`codex-rs/core/src/session/turn.rs:3081`、`codex-rs/collaboration-mode-templates/src/lib.rs:1`。

## 模型、网关与配置

| 机制 | 优点、代价与可迁移做法 | 源码定位 |
| --- | --- | --- |
| Provider 能力表 | `model-provider-info` 描述 wire API、认证、端点、超时、重试和 WebSocket 能力。源码中的 `WireApi` 支持 Responses，自建兼容端点需接受相应合同。Ollama 与 LM Studio 也按 Responses 配置。Nano 的 Chat Completions 和 DeepSeek 适配可以继续保留，先抽出输入、工具、结束、用量和错误的统一能力表。 | `codex-rs/model-provider-info/src/lib.rs:122`、`codex-rs/model-provider-info/src/lib.rs:204`、`codex-rs/model-provider-info/src/lib.rs:785` |
| 模型目录 | `models-manager` 分出内存、文件缓存、按需网络刷新和常驻内置目录。读取可以保留元数据来源，缓存按可用身份隔离。模型列表或能力获取失败时，有机会使用明确的本地信息，且 UI 能说明提供方。额外复杂度来自缓存和账号切换。 | `codex-rs/models-manager/src/manager.rs:57`、`codex-rs/models-manager/src/manager.rs:127`、`codex-rs/models-manager/src/manager.rs:216`、`codex-rs/models-manager/src/manager.rs:238`、`codex-rs/models-manager/src/manager.rs:264` |
| 请求成型 | `Prompt` 是面向运行时的提示合同，`ModelClient` 再选择传输、设置推理/文本参数、规范化图像输入和构造类型化请求。专门的 `codex-api` 管理 endpoint、Responses、SSE 与协议错误，`codex-client` 提供传输、退避和采样接口。调试一次“工具定义为什么消失”可分别查看投影后的提示和实际适配。 | `codex-rs/core/src/client_common.rs:22`、`codex-rs/core/src/client.rs:654`、`codex-rs/core/src/client.rs:1443`、`codex-rs/codex-api/src/lib.rs:1`、`codex-rs/codex-client/src/lib.rs:1` |
| WebSocket 增量与回退 | 支持时才连接。轮次级客户端保存上次完整请求、连接及响应引用，适用条件成立时使用 `previous_response_id` 走增量。提示条件、授权归属、连接代数或窗口改变时会放弃旧状态。临时 HTTP 回退有冷却，收到升级被拒的情况另行处理。预热和缓存价值需经首 token、输入字节、重复尝试及用户完成率对照确认。 | `codex-rs/core/src/client.rs:12`、`codex-rs/core/src/client.rs:363`、`codex-rs/core/src/client.rs:505`、`codex-rs/core/src/client.rs:573`、`codex-rs/core/src/client.rs:877`、`codex-rs/core/src/client.rs:927`、`codex-rs/core/src/client.rs:1516` |
| 错误和身份边界 | 登录凭据和 provider 侧调用分工。`response-debug-context` 从头和错误提取有限的定位信息并生成较克制的 telemetry 文案。实验性的 `runtime-agent-instance` 由宿主拥有运行期密钥，按特定身份与配置提供运行时认证，默认关闭且依赖服务支持。Nano 可先实现错误类别、请求 ID、重试次数和安全文案。 | `codex-rs/core/README.md:90`、`codex-rs/response-debug-context/src/lib.rs:24`、`codex-rs/response-debug-context/src/lib.rs:54`、`codex-rs/runtime-agent-instance/src/lib.rs:24`、`codex-rs/features/src/lib.rs:2800` |
| 配置层和可解释性 | 配置按来源分层，支持获取值来源和某层被停用的原因。项目未受信时其层可展示停用原因，合并不应用它。系统、企业、用户、profile、项目、会话和旧管理配置的实际优先级见配置说明，受管要求单独检验。Nano 的设置页适合增加当前值、生效来源和变更适用范围，便于复现一次请求。 | `codex-rs/config/src/loader/README.md:24`、`codex-rs/config/src/loader/mod.rs:242`、`codex-rs/config/src/loader/mod.rs:385`、`codex-rs/config-schema/src/main.rs:15` |

## 如何给模型正确的事实

| 来源与时机 | 可复用的设计 | 需要验证的边界 |
| --- | --- | --- |
| 项目指令 | `agents_md.rs` 沿最近项目根到 CWD 顺序发现说明，一层优先可用的 `AGENTS.override.md`，支持合法的替代名。发现使用实际执行环境的文件系统，多环境共享项目文档预算和时限。未受信项目和零预算时忽略项目文档。`AgentsMdManager` 把全局、线程和项目指令汇成管理快照，读权限收紧时可使不可访问的旧规则失效。来源见 `codex-rs/core/src/agents_md.rs:1`、`codex-rs/core/src/agents_md.rs:68`、`codex-rs/core/src/agents_md.rs:218`、`codex-rs/core/src/agents_md_manager.rs:67`。 | 测祖先规则排序、工作树、环境切换、设置实时更新、有预算截断及指令来源展示。全局与线程指令有各自边界。 |
| 有类型的上下文片段 | `context-fragments` 提供带归属的格式化接口，Core 有权限、项目、环境、工具变化、插件、Hook、回复和任务状态各自的片段。注入通过验证，应用方可区分实际用户消息、系统产生的环境事实和不受信任来源。来源见 `codex-rs/context-fragments/src/lib.rs:8`、`codex-rs/core/src/context/mod.rs:95`、`codex-rs/core/src/session/inject.rs:63`、`codex-rs/core/src/codex_thread.rs:963`。 | 将说明信息与可执行权限分开建模。外部工具的输出、IDE 文本和本地仓库内容经过各自信任边界，占用上下文预算。 |
| 模型投影 | 运行时维护带 metadata 的历史，发送前做当前模型适配。缺少调用结果时可补规范的合成输出，孤立输出可过滤，非法或无法表现的媒体按支持情况处理。调用配对使用标识和类型。来源见 `codex-rs/history/src/lib.rs:68`、`codex-rs/core/src/context_manager/normalize.rs:92`、`codex-rs/core/src/context_manager/normalize.rs:207`、`codex-rs/core/src/context_manager/normalize.rs:260`。 | 对断流、压缩、重放、切模型与撤销保留边界测试。合成的协议占位在 UI 中须和真实执行收据可区分。 |
| 编排和验证 | `prompts` 集中管理压缩、权限、模型、协作与代码审查片段，`collaboration-mode-templates` 提供计划与默认模板。可以把“先看真正调用入口、修改保持小、执行验证后给证据”作为少量可测试约定。独立 Review 有自己的任务和线程路径，可把审查意见与修改结果分开记录。来源见 `codex-rs/prompts/src/lib.rs:12`、`codex-rs/collaboration-mode-templates/src/lib.rs:1`、`codex-rs/core/src/session/review.rs:6`、`codex-rs/core/src/tasks/mod.rs:81`。 | 固定模型、任务、上下文和预算，记录首轮完成、非目标改动、验证命令、实际退出码与工作树。避免仅比较最终文案。 |

### 长会话、预算与压缩

1. **上下文窗口有显式测量。** `context_window_token_status` 一并比较使用数据、估算量、模型窗口和自动压缩阈值。轮次入口会处理采样前的压缩，模型切换可能改变阈值。采样循环也在后续工具结果导致历史增长时重新评估。Nano 可用同一规则覆盖各 provider 的上下文窗口。来源见 `codex-rs/core/src/session/context_window.rs:8`、`codex-rs/core/src/session/turn.rs:1826`、`codex-rs/core/src/session/turn.rs:1961`。
2. **压缩保留可追溯事实。** v2 远端路径有独立请求、结果安装和保留内容选择。源码明确保存带来源的用户输入及部分固定项目，按保留预算截断并计入媒体。自动压缩的后台投机路径要求 feature 和选中的 provider capability，默认关闭。同一任务后来需要重读原记录时，压缩摘要和原始事实可使用不同引用。来源见 `codex-rs/core/src/compact_remote_v2.rs:125`、`codex-rs/core/src/compact_remote_v2.rs:587`、`codex-rs/core/src/compact_remote_v2.rs:777`、`codex-rs/core/src/session/async_compaction.rs:42`、`codex-rs/features/src/lib.rs:2764`。
3. **会话恢复区分 checkpoint 和尾部。** `rollout_reconstruction` 检查最新压缩是否具备完整的替换历史及窗口等恢复数据。符合条件时以 checkpoint 和后一段重建，旧格式或不完整 checkpoint 需要扩大 replay 范围。撤销后的幸存段、旧压缩格式、原生输入元数据和设置另行处理。来源见 `codex-rs/core/src/session/rollout_reconstruction.rs:62`、`codex-rs/core/src/session/rollout_reconstruction.rs:191`、`codex-rs/core/src/session/rollout_reconstruction.rs:563`、`codex-rs/history/src/lib.rs:622`。
4. **预算与上下文容量是两个变量。** 轮次的输入容量限制是否需要压缩，工作预算控制是否还能继续发模型请求或开展后续动作。`rollout_budget` 将预算账户、工作门槛和提示单独建模。`turn_timing` 将前台首 token、首可见消息和后续阻塞原因分开观测。Nano 已发现 SDK 内部重试可能不进入请求预算，可先在 provider 实际发送处增加尝试序号，并分别记录背景摘要和正常轮次。来源见 `codex-rs/core/src/rollout_budget.rs:19`、`codex-rs/core/src/turn_timing.rs:69`、`codex-rs/core/src/turn_timing.rs:668`、Nano `src/agent/turnBudget.ts:69`。

## 历史、存储和排障各自承担什么

| 数据层 | 事实来源和恢复语义 | 维护成本 |
| --- | --- | --- |
| 模型视图与历史类型 | `history` 定义 `RolloutItem`、带 harness metadata 的 `ResponseItemEnvelope`、压缩恢复元数据、保留内容和历史初始化形状。UI 使用语义项目而模型看到实际传输所需的投影视图。来源见 `codex-rs/history/src/lib.rs:68`、`codex-rs/history/src/lib.rs:453`、`codex-rs/history/src/lib.rs:622`。 | 添加一种事件、媒体或工具时，要决定它是否需要持久化、在模型侧是否可见、对 UI 是否有独立展示。 |
| Rollout 记录 | `rollout` 选择哪些模型输入输出与事件可持久化，可裁剪特定 MCP 内容。Recorder 负责 JSONL writer、会话元数据、文件检索和恢复路径。恢复可以根据已落盘的事实构造客户端视图，工具再执行须由新轮次显式授权和调度。来源见 `codex-rs/rollout/src/policy.rs:31`、`codex-rs/rollout/src/policy.rs:141`、`codex-rs/rollout/src/recorder.rs:85`、`codex-rs/rollout/src/recorder.rs:1961`。 | 列表、写队列和截断恢复需要一致的版本合同。日志落盘前崩溃是一个独立用例，可在 UI 中展示未确认。普通历史也含敏感的工作内容，显示和导出需要范围约束。 |
| Thread store 与查询 | `ThreadStore` trait 暴露创建、追加、flush、元数据和查询操作。Local 实现协调 rollout 文件、当前写入者、SQLite 查询投影等，in-memory 实现可供测试或调试。`read_history_head`、`list_turns` 与 `list_items` 让长历史按窗口加载。来源见 `codex-rs/thread-store/src/store.rs:191`、`codex-rs/thread-store/src/store.rs:292`、`codex-rs/thread-store/src/local/mod.rs:577`、`codex-rs/thread-store/src/local/thread_history/read.rs:107`、`codex-rs/thread-store/src/in_memory.rs:539`。 | 持久化、当前工作与分页列表口径需要共同测试。派生索引丢失、尾端未刷盘、旧文件、分支历史的边界都需验证。 |
| SQLite 状态 | `StateRuntime` 按领域管理状态、日志、记忆、目标、队列和历史等数据库句柄和迁移。跨进程并发、NFS 迁移和未来迁移版本有专门处理与测试。来源见 `codex-rs/state/src/runtime.rs:102`、`codex-rs/state/src/runtime.rs:668`、`codex-rs/state/src/sqlite/nfs.rs:23`。 | Nano 当前会话规模可先保留 JSONL，只有检索、并发写或分页需求经测量确立后再增加结构索引。 |
| 本地因果追踪 | `rollout-trace` 显式开启后把原始事件与载荷存入本地包，离线归约成线程、推理、工具、命令与消息之间的图。写入与归约要求同一可执行文件。它适合解释“哪次请求导致这条工具调用”，也可能包含完整的提示、工作区路径和日志。来源见 `codex-rs/rollout-trace/README.md:1`、`codex-rs/rollout-trace/README.md:13`、`codex-rs/rollout-trace/README.md:26`。 | 更适合调试夹具和显式同意的本地诊断。Nano 可先做结构化关联 ID 和有限字段，只有需要逐步比对异常链路时才扩充原始证据捕获。 |

## 目标、子代理和用户转向

- **目标的进度独立持久化。** `ext/goal` 通过线程事件处理目标状态、进度和恢复。用户可置换或清除目标，运行时考虑空闲状态、阻挡条件、目标状态和剩余预算。Accounting 将工具结算、token、所属轮次和已记账增量区分，减少并行回调重复计数。这个源码版本的 `Goals` 规格标记为 Stable 且默认启用。来源见 `codex-rs/ext/goal/src/runtime.rs:241`、`codex-rs/ext/goal/src/runtime.rs:492`、`codex-rs/ext/goal/src/runtime.rs:516`、`codex-rs/ext/goal/src/accounting.rs:252`、`codex-rs/features/src/lib.rs:2566`。
- **委派是有身份和生命周期的线程关系。** `agent-roles` 发现并校验角色文件，`agent-graph-store` 保存父子边及状态。Core 分配角色、环境、预算和线程槽，交付任务并在恢复时重建父子层级。`MultiAgentV2` 是此提交的 Stable 功能项，默认关闭。角色和并行数会改变成本、对同一文件的争用以及父线程如何核对结果。来源见 `codex-rs/agent-roles/src/lib.rs:1`、`codex-rs/agent-graph-store/src/lib.rs:1`、`codex-rs/core/src/agent/control/spawn.rs:730`、`codex-rs/core/src/agent/control/spawn.rs:1147`、`codex-rs/features/src/lib.rs:1882`。
- **Nano 先做可验证的单代理转向。** 除任务开始外，补充等待审批、等待异步命令、采样失败、暂停及已恢复等事件。用当前实际任务和轮次标识来确认新输入归属。确定工作区分配与审阅流程后，子 Agent 才适合获得具体文件范围、完成条件和独立输出。目标自动延续的判定宜结合测试或用户要求的可核实状态。

## Core 一级目录模块图谱

| 路径 | 责任与取舍 | 入口 |
| --- | --- | --- |
| `codex-rs/core/src/agent` | 子代理注册、任务交付、接收、执行环境继承、预算、暂停恢复和关闭。角色设定、线程归属与工具权限需要一致。 | `codex-rs/core/src/agent/control.rs:1`、`codex-rs/core/src/agent/control/spawn.rs:730` |
| `codex-rs/core/src/apps` | Apps 相关的模型可见内容和工具呈现。输出适合走连接器发现与启用态。 | `codex-rs/core/src/apps/mod.rs:1`、`codex-rs/core/src/apps/render.rs:1` |
| `codex-rs/core/src/client` | 按投递目的处理响应，配合客户端 transport、事件流和用量控制。 | `codex-rs/core/src/client/response_delivery.rs:22` |
| `codex-rs/core/src/compact_audio` | 文件音频上下文的长输入恢复和重试，结合媒体能力与请求预算。 | `codex-rs/core/src/compact_audio.rs:37` |
| `codex-rs/core/src/config` | 将低层多来源配置加工为 Core 需要的有效设置、校验和进程环境。 | `codex-rs/core/src/config/mod.rs:1` |
| `codex-rs/core/src/context` | 用类型表示模型可见的上下文片段，如用户规则、权限、工具、诊断、实时、子代理和预算。 | `codex-rs/core/src/context/mod.rs:95` |
| `codex-rs/core/src/context_manager` | 归档、上下文裁剪、模型可见投影、媒体可用性和调用配对。 | `codex-rs/core/src/context_manager/history.rs:1555`、`codex-rs/core/src/context_manager/normalize.rs:92` |
| `codex-rs/core/src/environment_selection` | 执行环境连接、选择、配额与当前工作目录快照。绝对路径应由其实际执行环境解释。 | `codex-rs/core/src/environment_selection.rs:147`、`codex-rs/core/src/environment_selection.rs:1402` |
| `codex-rs/core/src/exec_policy` | 决定当前命令操作是否满足执行策略，处理程序身份、父子政策继承和模型可见指导。 | `codex-rs/core/src/exec_policy.rs:48`、`codex-rs/core/src/exec_policy.rs:288` |
| `codex-rs/core/src/guardian` | 与审批、安全审阅请求、回执和证据投影相关的 Core 编排。决策归因由专门数据结构表达。 | `codex-rs/core/src/guardian_review.rs:1`、`codex-rs/core/src/guardian/review_session.rs:1` |
| `codex-rs/core/src/hook_runtime` | 将用户输入、工具和轮次事件接到 Hook 调度、采样及延迟结果。 | `codex-rs/core/src/hook_runtime.rs:1`、`codex-rs/core/src/session/turn.rs:1215` |
| `codex-rs/core/src/mcp_tool_call` | MCP 工具调度、审批和结果转换的 Core 边界。 | `codex-rs/core/src/mcp_tool_call.rs:1` |
| `codex-rs/core/src/plugins` | 插件发现状态、显式提及、模型渲染、Skill 快照及来源追踪。 | `codex-rs/core/src/plugins/mod.rs:1`、`codex-rs/core/src/plugins/mentions.rs:1` |
| `codex-rs/core/src/realtime_conversation` | 实时代理会话、音频/文本通路、已建立调用及附属通道的状态。连接细节由实时基础设施实现。 | `codex-rs/core/src/realtime_conversation.rs:92`、`codex-rs/core/src/realtime_conversation.rs:268` |
| `codex-rs/core/src/realtime_history` | 实时转录的展现、事件顺序和 handoff 回到普通会话上下文。 | `codex-rs/core/src/realtime_history.rs:75`、`codex-rs/core/src/realtime_history.rs:104` |
| `codex-rs/core/src/rollout_budget` | 收费范围、工作门槛、使用上限和预算提醒的运行期策略。 | `codex-rs/core/src/rollout_budget.rs:19` |
| `codex-rs/core/src/sandboxing` | 在运行时选择并构造满足当前权限的沙箱请求，作为统一执行的输入。 | `codex-rs/core/src/sandboxing/mod.rs:1`、`codex-rs/core/README.md:22` |
| `codex-rs/core/src/session` | 启动、输入队列、轮次、逐步设置、历史投影、安全中断、压缩与事件交汇，跨域分支最多。 | `codex-rs/core/src/session/mod.rs:256`、`codex-rs/core/src/session/turn.rs:234` |
| `codex-rs/core/src/state` | 运行中的 session、turn、service 及 token/窗口状态，供逐轮处理访存与锁协调。 | `codex-rs/core/src/state/mod.rs:1` |
| `codex-rs/core/src/tasks` | 正常任务、压缩、代码审阅和用户命令等统一生命周期适配，负责工具与轮次收尾。 | `codex-rs/core/src/tasks/mod.rs:81`、`codex-rs/core/src/tasks/mod.rs:210` |
| `codex-rs/core/src/thread_manager` | 拆出的线程注册、关闭和模型目录协作，主入口管理线程集合。 | `codex-rs/core/src/thread_manager.rs:390`、`codex-rs/core/src/thread_manager.rs:716` |
| `codex-rs/core/src/tools` | 工具路由、能力定义和实际执行处理器。具体执行与扩展见工具章节。 | `codex-rs/core/src/tools/mod.rs:1` |
| `codex-rs/core/src/turn_timing` | 轮次首 token、首消息、等待阻塞、细分阶段与报告。 | `codex-rs/core/src/turn_timing.rs:69`、`codex-rs/core/src/turn_timing.rs:668` |
| `codex-rs/core/src/unified_exec` | 长时运行和带会话的进程执行，收拢终端状态、作业与 stdin 处理。 | `codex-rs/core/src/unified_exec/mod.rs:1`、`codex-rs/core/src/unified_exec/stdin_approval.rs:1` |
| `codex-rs/core/src/utils` | Core 内部路径等基础帮助。影响沙箱边界的规范化仍由执行层校验。 | `codex-rs/core/src/utils/mod.rs:1`、`codex-rs/core/src/utils/path_utils.rs:1` |

一级目录之外还有直接位于 `src` 的模块。`codex_thread.rs`、`thread_input.rs`、`thread_spawn.rs`、`thread_store_builder.rs` 和 `thread_rollout_truncation.rs` 承担会话入口、输入与存储适配。`agents_md.rs`、`agents_md_manager.rs`、`model_request.rs`、`client.rs` 和 `responses_retry.rs` 决定规则、模型请求和重试。`compact.rs`、`compact_remote_v2.rs`、`compact_token_budget.rs`、`compact_retained_tool_outputs.rs`、`compact_pending_input.rs` 和 `compact_model_fallback.rs` 则分开处理不同压缩触发与保留问题。其余直接模块包含补丁、命令、安全、语音、外部工具与平台接入。统一的模块与公开重导出可从 `codex-rs/core/src/lib.rs:1` 审阅。

## 本章覆盖的 Cargo 工作区成员

| 工作区路径 | 可复核的职责 |
| --- | --- |
| `codex-rs/core` | 模型循环、状态、事件和工具编排，见本章核心模块图谱。入口 `codex-rs/core/src/lib.rs:1`。 |
| `codex-rs/core-api` | 公共 Rust facade，重导出线程管理和相关合同。入口 `codex-rs/core-api/src/lib.rs:1`。 |
| `codex-rs/protocol` | 模型项、轮次输入、操作与事件信封。区分工具、聊天、权限和生命周期。入口 `codex-rs/protocol/src/lib.rs:1`。 |
| `codex-rs/protocol/tests/support` | 协议测试夹具和文本断言扩展。入口 `codex-rs/protocol/tests/support/lib.rs:1`。 |
| `codex-rs/thread-manager-sample` | 启动线程并接收一轮事件的集成样例，适合核对 public facade 调用顺序。入口 `codex-rs/thread-manager-sample/src/main.rs:99`、`codex-rs/thread-manager-sample/src/main.rs:443`。 |
| `codex-rs/thread-context-ids` | 为线程和请求分配上下文标识，支撑恢复、追踪关联及请求归因。入口 `codex-rs/thread-context-ids/src/lib.rs:11`。 |
| `codex-rs/thread-context-ids/tests/support` | 线程上下文身份的共享测试帮助。入口 `codex-rs/thread-context-ids/tests/support/lib.rs:1`。 |
| `codex-rs/context-fragments` | 带来源的模型可见片段、旁路会话边界及摘要类型。入口 `codex-rs/context-fragments/src/lib.rs:8`。 |
| `codex-rs/history` | 轮次历史、保留条目、追加日志记录和压缩恢复合同。入口 `codex-rs/history/src/lib.rs:1`、`codex-rs/history/src/lib.rs:453`。 |
| `codex-rs/rollout` | 记录筛选、序列化、读写与现有会话查询。入口 `codex-rs/rollout/src/recorder.rs:85`、`codex-rs/rollout/src/policy.rs:31`。 |
| `codex-rs/rollout-trace` | 从顺序事件与载荷得到本地可重放的因果数据。入口 `codex-rs/rollout-trace/README.md:1`。 |
| `codex-rs/thread-store` | 线程级存储协议与持久化、分页和测试实现。入口 `codex-rs/thread-store/src/store.rs:191`。 |
| `codex-rs/state` | 线程、目标、队列、日志、记忆等数据库领域及迁移。入口 `codex-rs/state/src/runtime.rs:102`。 |
| `codex-rs/config` | 带来源与信任态的分层配置、合并和要求验证。入口 `codex-rs/config/src/loader/README.md:1`。 |
| `codex-rs/config-schema` | 从配置结构生成 schema 产物。入口 `codex-rs/config-schema/src/main.rs:15`。 |
| `codex-rs/features` | 登记功能名、阶段与默认值，为配置及会话启用分支提供合同。入口 `codex-rs/features/src/lib.rs:1882`。 |
| `codex-rs/model-provider` | 组合 provider 能力、工作区路由与认证上下文。入口 `codex-rs/model-provider/src/lib.rs:1`。 |
| `codex-rs/model-provider-info` | Provider 配置和 wire API 能力描述与验证。入口 `codex-rs/model-provider-info/src/lib.rs:122`。 |
| `codex-rs/models-manager` | 模型目录、缓存、按身份刷新和 fallback。入口 `codex-rs/models-manager/src/manager.rs:57`。 |
| `codex-rs/codex-client` | provider 请求，传输错误、SSE、退避与请求 telemetry。入口 `codex-rs/codex-client/src/lib.rs:1`。 |
| `codex-rs/codex-api` | Responses、Realtime、文件等 endpoint、模型事件和传输错误映射。入口 `codex-rs/codex-api/src/lib.rs:1`。 |
| `codex-rs/runtime-agent-instance` | 有门控的运行时身份绑定和注册合同。入口 `codex-rs/runtime-agent-instance/src/lib.rs:24`。 |
| `codex-rs/agent-identity` | 代理注册、身份断言与身份上下文合同。入口 `codex-rs/agent-identity/src/lib.rs:98`。 |
| `codex-rs/agent-roles` | 代理角色配置文档发现、解析和加载。入口 `codex-rs/agent-roles/src/lib.rs:1`。 |
| `codex-rs/agent-graph-store` | 父子线程图、状态和本地存储访问。入口 `codex-rs/agent-graph-store/src/lib.rs:1`。 |
| `codex-rs/ext/goal` | 长期目标、运行中状态、预算计量、恢复与空闲延续。入口 `codex-rs/ext/goal/src/runtime.rs:516`。 |
| `codex-rs/attachment-store` | 图像、音频等附件上传、解析、元数据与有效期合同。入口 `codex-rs/attachment-store/src/lib.rs:32`。 |
| `codex-rs/response-debug-context` | 为失败请求提取定位信息，归一化诊断和 telemetry 文案。入口 `codex-rs/response-debug-context/src/lib.rs:14`。 |
| `codex-rs/prompts` | 压缩、权限、协作、模型消息、审阅和规划提示片段。入口 `codex-rs/prompts/src/lib.rs:1`。 |
| `codex-rs/collaboration-mode-templates` | Plan 与默认协作模板。入口 `codex-rs/collaboration-mode-templates/src/lib.rs:1`。 |
| `codex-rs/turn-milestones` | 对助手文字、工具启动等轮次阶段的观察与匹配。入口 `codex-rs/turn-milestones/src/lib.rs:15`。 |
| `codex-rs/user-input` | 在输入边界解析和快照本地媒体，给 Core 一致的已解析输入。入口 `codex-rs/user-input/src/lib.rs:6`。 |
| `codex-rs/tool-call-id` | 类型化的工具调用标识，允许追踪授权、结果和模型引用。入口 `codex-rs/tool-call-id/src/lib.rs:9`。 |

## Nano 可验证的实施顺序

| 顺序 | 落点与质量目标 | 最小验收 |
| --- | --- | --- |
| 第一 | 明确 `SessionRuntime` 接受、排队、运行、等待、失败与完成事件。每个工具步骤以稳定 ID 更新。为缺少终止标志、内容截断和传输失败提供独立结论。 | 用固定 SSE 流和预设工具，逐项对比终端当下的条目、会话日志和恢复后的条目。失败工具的回执和模型错误同时保留。 |
| 第二 | 把请求设置、指令和历史投影的生效来源记入诊断，补齐规则目录、命令验证、并行和失败后的纠偏。保持 Chat Completions 和 DeepSeek 适配。 | 同模型、同上下文和同任务的对照中，核对工具参数、命令退出码、行号、工作区变化及非目标文件。计量实际调用、首轮通过与需重试的次数。 |
| 第三 | 明确压缩 checkpoint、补充用户输入保留、结果重建和分页。只在有实际需求时增加新的索引后端。 | 夹具覆盖压缩后切模型、断流、恢复、重放与分页。不同事件重建路径能产生相同的应展示结论。 |
| 第四 | 试验对当前轮次的显式转向，以及受限的独立审阅或委派。让长目标的继续条件可以直接验证。 | 模拟模型流中到达第二条用户约束、后台命令结算、关闭重开。任务只计量一次，任务边界和需要用户决定的输入有明确去向。 |

Codex 已收录可对照的测试，包括恢复切换模型保留基础指令、压缩后恢复或派生线程保持模型历史、重试应用服务端退避。它们是测试设计参考，验收 Nano 应使用对应的入口和实际状态。来源见 `codex-rs/core/tests/suite/resume.rs:176`、`codex-rs/core/tests/suite/compact_resume_fork.rs:196`、`codex-rs/core/tests/suite/retry_after.rs:632`。
