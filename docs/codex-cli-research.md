# Codex CLI 工程研究

**2026-12-12 专题补充**　[配色、排版与交互设计](codex-cli-study/07-visual-design-and-interaction.md) 对照三张实机截图、Codex CLI 0.177.3 发布源码与 Nano M3.6 的渲染结果，附焦点切换示意、行内 diff 用色和四种窗口尺寸的实测。下文保留早期工程研究的版本基线。

研究基线为 Codex `68a2a735ea` 和 Nano `675c150`。截图单独对照标注版本 `rust-v0.172.0`。重点是终端中如何看清 Agent 的动作、核对差异和打开产物，再沿事件、执行与请求追到全工程。后续取舍见 [Nano 采用建议](codex-cli-nano-adoption.md)。

## 结论

**Codex CLI 是 Nano 的首要终端交互参考。** 截图里最值得借鉴的是证据出现的位置。文件修改贴在执行它的对话步骤上，命令状态与输出一起出现，结果里的文件链接又能打开同屏预览。用户可以从问题回到操作、从操作回到可核对的文件，继续对话时仍保留现场。

支撑这套交互的是三个明确的数据边界。模型的消息与工具调用由核心维护，客户端接收带身份和生命周期的事件，TUI 再按当前焦点、视口与用途渲染。代码差异也有不同时间范围：一次工具的提议或实际结果、本轮净变更、工作树差异、打开时的文件内容。把这些来源放在正确位置，比单独调整配色更能提高可审阅性。

Nano 现有 OpenTUI、版本化会话、工作树审阅、ConPTY 和验证收据已具备实现基础，且此前已参考 `rust-v0.174.0-alpha.17` 的启动、输入和对话界面。下一步应补齐同轮动作的因果顺序、当次补丁证据、同屏文件与工作树审阅，然后让 JSONL 与 TUI 消费同一应用事件。参见 Nano [已有的 Codex 界面来源](../licenses/codex/README.md)、[实施路线图](nca-coding-agent-implementation-plan.md)。

## 从截图反查源码

| 图中可观察的事实 | 对应工程路径 | Nano 可以复用的交互原理 |
| --- | --- | --- |
| 用户问题自成一块，随后是编辑、命令和结果 | 输入经过 composer 与 `TurnStart` 或 `TurnSteer`，通知组装为用户、助手、工具和状态等 `HistoryCell`。见 `codex-rs/tui/src/chatwidget/input_flow.rs:30`、`codex-rs/tui/src/history_cell/mod.rs:174`。 | 用户意图和 Agent 动作在同一按时间排列的视图里。工具进入时把前一段正文稳定落位，保留实际交错。 |
| `Edited index.py (+5 -1)`，展开后有行号、增删与语法颜色 | 内联文件变更根据单次 patch item 生成，独立于工作树视图。开始、增量和完成事件提供不同的证据。见 `codex-rs/core/src/tools/handlers/apply_patch.rs:114`、`codex-rs/core/src/tools/events.rs:250`、`codex-rs/tui/src/diff_render.rs:431`。 | 默认展示文件名、状态与行数，展开时看到当次变更。运行中预览和落盘证据的状态可区分。 |
| `Ran python3 index.py`，下面一行显示 15 项检查通过与写入文件 | 命令动作有紧凑标题、结构化运行结果及有界输出。截图里的检查数量是命令输出，需要结合真实退出码判定。见 `codex-rs/tui/src/chatwidget/command_lifecycle.rs:386`、`codex-rs/tui/src/exec_cell/compact.rs:95`。 | 命令摘要贴在实际动作下，把退出码、运行中、超时或取消交给执行事实驱动。主对话只需显示相关结果。 |
| 可打开的 `bench.md` 和右侧 Markdown 标签 | 发布标签与主线都有匹配阅读、查找与链接说明的测试。右侧显示所打开文件，左侧继续保留任务现场。见 `codex-rs/tui/src/app/sidebar_document_tests.rs:281`、`:293`。 | 文件链接是交付证据的入口。查看、查找、返回输入各有焦点，窄窗继续提供单面板入口。 |
| 底部保持输入，轮次结束行和按键提示分开 | 结束信息由独立 history cell 呈现，输入区和快捷键由当前交互状态驱动。见 `codex-rs/tui/src/history_cell/separators.rs:106`、`codex-rs/tui/src/app/owned_transcript.rs:438`。 | 读历史或差异时保留无干扰草稿。工作时长和终态出现在所属轮次，避免用空闲状态猜任务是否完成。 |

本地 `rust-v0.172.0` 指向 `3d86e43b07`，主线研究提交为 `68a2a735ea`，两者共同基点为 `39c29c3bb6`。图中同时出现的是左侧行内变更和右侧文件预览。0.172 发布树的 `/diff` 打开分页覆盖层，主线在侧栏可用时打开专用标签，否则仍回退到分页视图。当前主线并排布局在会话区域至少 100 列时启用，文件预览路径还限制 Windows 本机或 Windows 格式路径。Nano 应将 Windows 首测纳入侧栏验收。图中的样例、检查次数和耗时只说明这一画面。按标签和主线区分的源码及快照见 [终端专题](codex-cli-study/02-tui-and-interaction.md)。

## 全工程如何协作

```mermaid
flowchart LR
    UI["TUI、CLI 或 SDK"] --> RPC["App Server 或内嵌客户端"]
    RPC --> Session["ThreadManager 和轮次运行时"]
    Session --> Input["规则、历史、模型和实际可用工具"]
    Input --> Model["模型请求与响应流"]
    Model --> Tool["工具计划、审批、执行与结果"]
    Tool --> Session
    Session --> Store["会话记录和可选诊断证据"]
    Session --> Typed["有类型的消息、命令、补丁、差异和终态"]
    Typed --> RPC
    RPC --> UI
```

| 章节 | 模块范围 | 建议先读 |
| --- | --- | --- |
| [终端与交互](codex-cli-study/02-tui-and-interaction.md) | Ratatui、app、底部输入区、命令 Cell、差异渲染、侧栏文档、Markdown、流控制、焦点与回放 | 截图逐项追踪、四种差异/审阅入口、恢复和终端夹具 |
| [核心运行时、模型与状态](codex-cli-study/03-runtime-model-and-state.md) | Core、线程管理、请求、规则、路由、预算、压缩、状态、记录、目标和 Agent 角色 | 为什么请求接纳、工具结算和轮次完成需要独立表达 |
| [工具、执行与扩展](codex-cli-study/04-tools-execution-and-extensions.md) | 工具合同、补丁、进程、权限、工作树、文件索引、Skill、插件、MCP 与 Code Mode | 提议、落盘和轮次净差异各自意味着什么 |
| [协议、SDK 与分发](codex-cli-study/05-protocol-sdks-and-delivery.md) | App Server、JSON-RPC、CLI 与 exec、Python/TS SDK、连接、测试、支持设施和发布 | 同一轮次如何投影给 TUI、结构化命令行和 SDK |
| [模块总表](codex-cli-study/06-module-index.md) | 175 个显式 Cargo 成员、6 个其他包级清单、外围模块和大型 crate 的直接源码子模块 | 每个包的职责、入口与范围，11,146 个跟踪路径按归属计数 |

### 为什么这些机制有助于写出好代码

- **工作区规则和能力参与真正的模型请求。** 规则、协作模式、历史、Skill 和工具定义共同组成当前步骤的输入。上下文变更与稳定内容可以区别处理。固定同一模型和配置，才能测出装配方式对复用、行为和 token 成本的影响。参见 [模型请求专题](codex-cli-study/03-runtime-model-and-state.md)。
- **结构化执行结果形成可纠偏的反馈。** 语言生成后仍要经历执行授权、校验、输出和实际落盘。保存部分结果及失败原因，让下一步能核对差异和退出状态，让用户在代码继续变化前介入。参见 [工具专题](codex-cli-study/04-tools-execution-and-extensions.md)。
- **可审阅性让人更早参与判断。** 折叠冗长的只读探索，保留写入、失败和待确认的可见入口。查看文件或差异时，任务与正在输入的补充要求仍可保留。审查建议也需要能定位到文件、行或命令证据。参见 [终端专题](codex-cli-study/02-tui-and-interaction.md)。
- **多入口共享事实，故障更容易复现。** App Server 事件可驱动交互和脚本。稳定 ID、轮次快照和恢复后的待确认请求支持复跑，但把历史和真实执行分开仍是持久化和取消的关键。参见 [协议专题](codex-cli-study/05-protocol-sdks-and-delivery.md)。

### 与 Claude Code 研究的关系

两份快照都呈现了项目规则、工具反馈、Skill、压缩、委派和验证这些问题的解决思路。Codex CLI 在当前案例中提供了更直接的终端证据链：原生工具状态可沿领域事件追到执行或落盘事实，TUI 与 SDK 之间有独立协议。Claude Code 的 `/simplify`、按需 Skill 和诊断反馈仍适合用来设计质量试验。工程相似性可用来对照取舍，历史上的借鉴关系需要独立的提交或公开记录才能确定。参见 [Claude Code 工程研究](claude-code-comparative-analysis.md)。

Codex 方案的维护成本主要集中在多入口协议兼容、增量与恢复状态合并、并发工具收尾和多平台执行。将这些接口推广给实际第二个客户端时才抽象，可保持 Nano 的实现规模。渲染与执行的改进可以分别用快照、回环网关、真实命令退出码和安装产物验证。

## 证据范围与复核

- **静态分析**核对本地提交、版本标签、Cargo 列表、源码入口、跨层调用与已有测试断言。模块索引在固定 Git 树中计数。所有章节以当前主线为基线，涉及 0.172 的路径明确标出标签。
- **有限离线验证**通过 npm 启动器的 Windows 退出码测试和目标 WinGet 布局用例。启动器其余平台用例按条件跳过。整套打包布局在 Windows 运行时有非 Windows 目标卡在 POSIX 可执行位校验，详见 [分发专题](codex-cli-study/05-protocol-sdks-and-delivery.md)。
- **运行边界**本次环境没有可用的 Cargo 或 Bazel 命令，因此 Rust 验证依据测试源码、已存快照和协议夹具。对 OpenAI 远端服务和真实模型完成率的讨论是待评估的设计假设。

参考检出保持原样。这轮交付为研究与实施建议。
