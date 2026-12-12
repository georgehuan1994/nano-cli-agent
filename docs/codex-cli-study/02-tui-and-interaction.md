# 终端界面、交互与可审阅性

[Codex CLI 工程研究](../codex-cli-research.md) · [源码模块索引](06-module-index.md) · [Nano 对照与采用方案](../codex-cli-nano-adoption.md)

本章同时读取本地 `main@68a2a735ea`（2026-12-11）与截图标题所示的版本标签 `rust-v0.172.0@3d86e43b07`（2026-11-23）。两条历史在共同提交 `39c29c3bb6` 后分开。下文源码位置默认相对于 HEAD，标记「0.172」的定位按该标签查阅。

## 截图中的界面可以对应到哪些源码

截图左侧把任务、一次编辑、一次运行和最终交付按发生顺序排在同一记录。右侧是打开的 `bench.md` 文件预览。记录正文、运行证据和可继续阅读的产出同时可见，用户可以在保留原任务上下文的情况下核查 Agent 的说法。

| 截图中的元素 | 源码证据与边界 |
| --- | --- |
| 用户提示整块显示，后续是 Agent 与工具记录 | 输入经 `BottomPane`、`ChatWidget` 和 App Server 提交，收回的消息与动作会投影成 `HistoryCell`。用户消息 Cell 与助手消息、计划、工具、审批都有专门结构。见 `codex-rs/tui/src/bottom_pane/chat_composer.rs:14`、`codex-rs/tui/src/chatwidget/input_flow.rs:30`、`codex-rs/tui/src/history_cell/mod.rs:204`。 |
| `Edited index.py (+5 -1)`、行号、增删标记、高亮及 `Hide details` | `FileChange` 对应内联 patch Cell，折叠控件属于对话视图的单条活动。0.172 标签可定位 `codex-rs/tui/src/history_cell/patches.rs:15`、`codex-rs/tui/src/transcript_view/layout.rs:40`。HEAD 有独立 hunk 渲染与配色测试。见 `codex-rs/tui/src/diff_render.rs:431`、`:1538`。 |
| `Ran python3 index.py` 和一行检查结果 | 命令 Cell 有生命周期、紧凑标题和有界输出。该行「15 checks passed」在截图里是命令输出。是否达到验收仍要核对执行终态、退出码和实际运行的检查。见 `codex-rs/tui/src/chatwidget/command_lifecycle.rs:386`、`codex-rs/tui/src/exec_cell/compact.rs:95`。 |
| 对话里的 `bench.md` 链接、右侧标签、表格、阅读和查找提示 | 0.172 标签的 `codex-rs/tui/src/app/sidebar_document_tests.rs:192` 已有相同的 `↑/↓ read · f3 find · Tab link` 片段。HEAD 的 `codex-rs/tui/src/app/sidebar_document_tests.rs:281`、`:291` 检查标题、标签和实际提示。右侧展示文件内容，与左边 patch Cell 使用不同数据源。 |
| `Worked for <1s`、输入区底部模型和快捷键 | 耗时与完成时间由轮次分隔 Cell 生成，输入区模型、状态栏和按焦点变化的键位提示独立渲染。截图里的时间与模型文字只记录这一画面。见 `codex-rs/tui/src/history_cell/separators.rs:106`、`codex-rs/tui/src/app/owned_transcript.rs:438`。 |

本地树没有找到这张 `atlas` 示例的原始录制或对应 benchmark fixture。无法从截图确认打开右栏的具体操作、实际模型请求、脚本输出真伪和测量条件。下面分析能定位的行为、版本差异及现有测试。

## 从用户按下 Enter 到交付记录

| 阶段 | 路径与设计 |
| --- | --- |
| 应用启动 | 多命令入口调用 TUI，`run_main` 初始化终端与配置，`App::run` 选择连接和会话。App 循环同时消费终端事件、内部 `AppEvent`、线程事件和后台连接事件。接入与渲染各用自己的状态，无需让渲染回调执行模型轮次。见 `codex-rs/cli/src/main.rs:1151`、`codex-rs/tui/src/lib.rs:1202`、`codex-rs/tui/src/app/startup.rs:326`、`:1698`、`:1868`、`:1902`。 |
| 草稿与输入 | `bottom_pane/chat_composer` 处理文本、附件、slash 命令、历史与弹层，`ChatWidget` 进一步区分直接提交、运行中排队和引导当前轮。括号粘贴优先，缺少该事件的终端可用 `PasteBurst` 状态机识别快速粘贴，Enter、Tab 与输入法组合各有处理。见 `codex-rs/tui/src/bottom_pane/chat_composer.rs:118`、`:296`、`codex-rs/tui/src/bottom_pane/paste_burst.rs:22`、`codex-rs/tui/src/chatwidget/input_flow.rs:30`、`:346`、`:529`。 |
| 请求往返 | `AppServerSession` 用类型化 `TurnStart` 和 `TurnSteer` 请求。事件协议有 `turnId`、`itemId`、通知类型与终态。终端可以根据来源恢复和去重，也可以在多连接或子会话时把通知路由给正确的视图。见 `codex-rs/tui/src/app_server_session.rs:2201`、`:2229`、`:2266`、`codex-rs/tui/src/app/app_server_events.rs:391`、`codex-rs/app-server-protocol/src/protocol/v2/item.rs:1577`。 |
| 流式正文 | `AgentMessageDelta` 以轮次和条目配对。Markdown 收集器按换行提交稳定前缀，收尾时也会交回缺少换行的末行。控制器按队列压力和等待时长批量推进，保留顺序并限制密集 delta 导致的重绘。见 `codex-rs/tui/src/chatwidget/protocol.rs:198`、`:204`、`codex-rs/tui/src/markdown_stream.rs:1`、`:87`、`codex-rs/tui/src/streaming/mod.rs:1`。 |
| 工具插入 | 命令开始时提交前面的回答流，建立 active Cell，输出按调用 ID 追加。完成事件可能在前置 Cell 不再是当前活动时才到达，独立结算该调用以免覆盖仍在运行的探索组。工具与模型正文可以保持真实的交错顺序。见 `codex-rs/tui/src/chatwidget/command_lifecycle.rs:22`、`:57`、`:301`、`:378`。 |
| 收尾和回放 | `HistoryCell` 有适合实时、完整转录、折叠预览和原始导出的不同投影。活动 Cell 用 revision 使缓存失效。已持久化的 thread items 由 `thread_transcript` 投影回同类 Cell，探索组可以跨隐藏摘要聚合，在可见内容或轮次边界收束。较早历史按页取回，轮次条目用轮次内 ID 归并。见 `codex-rs/tui/src/history_cell/mod.rs:204`、`codex-rs/tui/src/chatwidget/transcript.rs:120`、`codex-rs/tui/src/thread_transcript.rs:1`、`:167`、`codex-rs/tui/src/app/history_pagination.rs:26`、`codex-rs/tui/src/app/history_completion.rs:1`。 |

**可见性策略。** 终端优先展示已发生的活动。相邻文件读取和搜索可以合为探索组，重复的等待调用可以压缩，写入、失败、审批和未知的晚到结果需要保留清晰归属。`ExecCell` 的实时输出设头尾和字节上限，短预览默认受渲染行数限制。原始输出与助手的总结来自不同字段。推理摘要有单独的协议和显示开关，截图中可验证的是已展示的用户、助手与工具活动。见 `codex-rs/tui/src/chatwidget/command_lifecycle.rs:333`、`codex-rs/tui/src/exec_cell/live_output.rs:7`、`codex-rs/tui/src/exec_cell/render.rs:43`、`codex-rs/tui/src/chatwidget/protocol.rs:226`。

## Inline diff、工作树 diff、审查与文件预览

### 行内 patch 的渲染链

`item/started` 的 `ThreadItemPayload::FileChange` 将变更列表转换为 `FileChange`，`on_patch_apply_begin` 创建 `PatchHistoryCell`。Cell 在紧凑模式展示每个文件路径和增删数量，再对正文限行，展开走完整投影。`transcript_view/layout` 按可用宽度计算详情并呈现披露控件。收尾由 `item/completed` 确定，当前成功时留下原 Cell，失败时追加失败 Cell。也就是说，源代码里 `Edited` 的首次出现可以早于真实结果。Nano 可以保留同一个活动 ID，在意图、正在改、成功、部分应用和失败之间原地转态，用已经确认的操作作为最终证据。见 `codex-rs/tui/src/chatwidget/protocol.rs:767`、`codex-rs/tui/src/chatwidget/tool_lifecycle.rs:11`、`:184`、`codex-rs/tui/src/history_cell/patches.rs:15`、`:45`、`codex-rs/tui/src/transcript_view/layout.rs:62`。

渲染器把 unified diff 解析为 hunk。删除行按旧侧计数，新增行按新侧计数，上下文同时推进。gutter、`+`/`-` 符号、整行填充和语法前景是不同层。语言由后缀推断，hunk 的上下文也能推进高亮解析状态。折行时继续保持语义颜色，路径按当前目录相对化，增加和删除的统计独立于当前宽度。语法主题定义了 diff scope 背景时优先采用主题语义，其余情况按前景和背景选择备用颜色。ANSI16 下保留符号和前景以适应能力限制。超限的文件、行或补丁仍可阅读文本，语法高亮只处理限制内的输入。见 `codex-rs/tui/src/diff_render.rs:1`、`:214`、`:376`、`:533`、`:634`、`:786`、`:855`、`:967`、`codex-rs/tui/src/render/highlight.rs:25`、`:333`。

| 入口 | 数据来源与结果 |
| --- | --- |
| 行内 `Edited` | 本次 patch item 的变更明细，位置由会话事件的发生顺序决定。执行状态需和这一条的完成事件关联。 |
| `/diff` 0.172 | 先显示计算进度，在会话目录运行 Git，`AppEvent::DiffResult` 确认 cwd 后进入 alternate screen 中的 `D I F F` pager。见 0.172 `codex-rs/tui/src/chatwidget/slash_dispatch.rs:501`、`codex-rs/tui/src/app/event_dispatch.rs:1672`。 |
| `/diff` HEAD | 发 `OpenDiff`，侧栏可用时先激活 diff 标签，再加载该会话工作树的 Git diff。以请求 UUID、后端、线程与 cwd 验证异步完成结果。重复命令更新同一标签，关闭或更换会话会使旧结果失效。侧栏能力不可用时仍用 pager。见主线提交 `cd30214700`、`codex-rs/tui/src/chatwidget/slash_dispatch.rs:580`、`codex-rs/tui/src/app/sidebar_document/diff.rs:56`、`:77`、`:127`、`codex-rs/tui/src/app/event_dispatch.rs:1654`。 |
| `TurnDiffUpdated` | 协议另有整轮差异通知。在本 HEAD 的 TUI 分支仅记调试信息并更新状态行。它与上述展示的证据链分别核对。见 `codex-rs/tui/src/chatwidget/protocol.rs:266`、`codex-rs/tui/src/chatwidget/protocol_requests.rs:172`。 |
| `/review` | 选择审查目标或输入要求，开始面向模型的审查轮次。工作树查看仍可作为独立的本地阅读操作。见 `codex-rs/tui/src/chatwidget/slash_dispatch.rs:440`、`:1216`、`codex-rs/tui/src/chatwidget/review.rs:5`。 |
| 点击或导航到 Markdown 文件 | 读取目标路径的内容到文档标签。内容可以在后续编辑中刷新，和此前 patch 的历史记录具有不同的时间范围。 |

工作树 viewer 会分别采集暂存、未暂存和未跟踪数据。部分 clone 缺少对象、路径无法解码或文件在读取期间消失时，有明确的「差异不完整」提示。Git 的退出码 1 可以表示发现差异，遇到读取错误还需查看实际输出和错误信息。侧栏将已有色彩的 Git 差异按 128 行分成有序 Cell，读取附近内容时才解码 ANSI 并布局。这个长文处理路径和把单条 patch 做语法高亮分开。见 `codex-rs/tui/src/get_git_diff.rs:108`、`:118`、`:128`、`:166`、`:197`、`codex-rs/tui/src/app/sidebar_document/diff.rs:20`、`:43`。

### 右侧文档可以怎么用

1. **打开目标。** 文本与链接元数据分离。文件链接带相对路径和可选行列位置，终端几何按普通字形计算，最后才添加语义链接及必要的 OSC 8 表示。打开文件经来源线程的工作区解析、连接和请求 ID，重复打开同后端同路径会复用标签或更新目标位置。见 `codex-rs/tui/src/terminal_hyperlinks.rs:1`、`:227`、`codex-rs/tui/src/app/sidebar_document.rs:739`、`:812`。
2. **选内容投影。** 独立 `DocumentSource` 区分文件和 Git diff，状态是加载中、失败、图片或 Ready 阅读器。普通 Markdown 走同一套富文本 renderer，包含表格、标题、代码和链接。带行列定位的链接和普通源码按源代码展示，上限为 1 MiB 和 10,000 行。阅读器复用 `TranscriptView` 的滚动、查找、选择和链接定位，隐藏聊天专有的跟随提示。见 `codex-rs/tui/src/app/sidebar_document.rs:141`、`:307`、`:328`、`codex-rs/tui/src/markdown_render.rs:370`、`:464`。
3. **区分主动阅读和模型打开。** 用户打开的是可关注更新的文件标签，先对父目录注册监听再读取，这能应对编辑器保存时替换文件。旧服务缺少监听协议时有 3 秒重读回退。模型打开的是带大小和数量限制的快照，可取消加载。远端工作区通过手动打开入口访问。打开方决定访问权限和是否跟随更新。见 `codex-rs/tui/src/app/sidebar_document/watch.rs:12`、`:52`、`codex-rs/tui/src/app/sidebar_document.rs:852`、`codex-rs/tui/src/app_server_session/fs.rs:192`。
4. **把阅读位置独立于焦点。** 读取逻辑以源内容偏移和位置为锚。加载时可恢复阅读位置，Tab 的链接导航与标签切换有明确的输入所有权。折叠侧栏、返回已打开标签或关掉由链接进入的标签，可恢复先前的焦点和标签。就绪、查找、选择和路径复制各显示适合自己的按键提示。见 `codex-rs/tui/src/transcript_view/document.rs:57`、`:61`、`codex-rs/tui/src/app/sidebar_document.rs:911`、`codex-rs/tui/src/app/sidebar_document/footer.rs:22`、`codex-rs/tui/src/app/sidebar_visibility.rs:38`、`:120`、`:214`。

**启用条件和窄屏。** 0.172 与 HEAD 的 `TuiWorkspace` 功能定义都标为稳定且默认开启。实际侧栏依赖 owned transcript、可用 alternate screen、编辑器/弹层输入归属和后端能力。HEAD 右侧并排布局用当前会话区域的宽度判断，`MIN_SPLIT_WIDTH` 为 100 个终端列，特殊区域占用或视图最大化也会改变布局。能打开预览与能同时并排呈现分别判断。HEAD 的文档预览按服务端平台和客户端类型检查，排除 Windows 路径与本机 Windows 预览路径，Cloud 也单独处理。这个边界对 Nano 尤其重要，截图无法充当 Windows 兼容证据，应从 Nano 已有工作区解析和只读能力出发做 Windows 首测。见 `codex-rs/features/src/lib.rs:1282`、`codex-rs/tui/src/local_settings.rs:40`、`:66`、`codex-rs/tui/src/app/side.rs:340`、`codex-rs/tui/src/app/side_pane.rs:35`、`:151`、`codex-rs/tui/src/app/owned_transcript.rs:384`、`codex-rs/tui/src/app_server_session/fs.rs:107`、`:226`。

## 显示稳定性的设计

- **两套转录归属。** Owned 模式由应用持有阅读视图、锚点、披露和可见布局，便于侧栏、滚动定位和查找。Terminal 模式把已完成行写入终端 scrollback，更容易兼顾已有的终端行为，代价是改宽后已写入的行需要从语义 Cell 重排。若流中发生重排，流结束后要从完整源文本再矫正。见 `codex-rs/tui/src/transcript_mode.rs:7`、`codex-rs/tui/src/insert_history.rs:1`、`codex-rs/tui/src/transcript_reflow.rs:1`。
- **缓存按内容和视口来。** App 持有记录和分页，`TranscriptView` 只拥有阅读/选择状态和有界缓存。活动 Cell 按 revision 或帧更新，稳定 Cell 需要在宽度、主题或终端颜色变化时失效。热区与选区跟随内容逻辑偏移，旧历史从上方插入时不会把用户拉到另一条记录。见 `codex-rs/tui/src/transcript_view.rs:1`、`codex-rs/tui/src/transcript_view/layout.rs:1`、`:447`、`:473`、`codex-rs/tui/src/chatwidget/rendering.rs:308`。
- **终端画面只更新变化单元。** TUI 合并终端和重绘事件，使用同步输出与 buffer diff，并将文字渲染和 escape 序列处理分层。组合输入、mouse drag 的起止、焦点变化和 alternate screen 的恢复有明确边界。外部编辑器交接会暂停或恢复输入，避免旧按键投到新焦点。见 `codex-rs/tui/src/custom_terminal.rs:728`、`codex-rs/tui/src/tui.rs:1102`、`:1693`、`codex-rs/tui/src/tui/event_stream.rs:452`、`:685`。
- **提示只显示真正可用的操作。** read、find、link 等操作与当前焦点、键位覆盖、是否有链接和可用宽度关联。截图看起来简洁依赖状态决策，纯文字级复用会遗漏输入冲突。见 `codex-rs/tui/src/app/sidebar_document/footer.rs:22`、`:57`、`codex-rs/tui/src/app/sidebar_document_tests.rs:288`。
- **输入和辅助功能属于正常交互。** 终端检测影响鼠标、色彩与图像路径。屏幕阅读器可以调整动效默认值，键盘查找、选择与链接在图形能力较弱的终端仍有各自的路径。可配置状态栏和主题是客户端状态，后端会话更新与本地偏好保持边界。见 `codex-rs/tui/src/screen_reader.rs:26`、`codex-rs/tui/src/local_settings.rs:3`、`codex-rs/tui/src/terminal_capabilities.rs`。

## TUI 模块地图

在 HEAD 用 `git ls-files codex-rs/tui/src` 统计得到 3,049 个跟踪文件，其中 46 个直属目录，258 个源目录根文件。下表覆盖 46 个目录，数量含源码、快照和局部说明。根级入口与辅助模块另列，职责以 `codex-rs/tui/src/lib.rs:110` 的模块声明及实际连接路径为准。

| 主题 | 直属目录与实际职责 |
| --- | --- |
| 应用与协议 | `app`（538）拥有连接、输入分发、线程视图、工作区、侧栏、审批、配置、重连和恢复。 `app_server_session`（31）封装 app-server 请求与会话参数，`bin`（1）提供 Markdown 事件调试入口。 |
| 轮次状态与主视图 | `chatwidget`（650）拥有提交、回复流、工具生命周期、队列与运行状态。 `thread_transcript`（12）投影持久化 items，`history_cell`（134）封装语义展示，`transcript_view`（108）提供布局、查找、选择、链接、滚动和活动披露。 `app_backtrack`（3）处理回退流程。 |
| 输入区与键位 | `bottom_pane`（559）包含 composer、textarea、历史、粘贴、候选项和权限/问题 UI。 `keymap`（12）管理按上下文解析的默认及自定义按键，`keymap_setup`（7）负责配置与键位可编辑反馈。 |
| 渲染与终端 | `tui`（35）负责输入、调度、终端托管和绘制事务，`custom_terminal`（6）维护 frame、滚动区和 buffer 输出，`terminal_capabilities`（22）探测与适配终端内外能力，`render`（10）包含渲染原语和高亮适配，`style`（3）维护语义主题。 `ui_tree`（23）将结构化 UI 内容解码、布局、测量和绘制。 |
| 文本、链接与图片 | `markdown_render`（52）渲染格式化文本与链接，`markdown_copy`（3）生成可复制的富文本表示，`terminal_hyperlinks`（3）维护链接与列位置，`transcript_image`（3）把图像嵌到阅读器，`image_decode`（2）提供图像解码能力，`inline_visualization`（1）承接内联可视化内容。 |
| 流式工具与显示 | `streaming`（25）负责按源文本和节奏推进回复，`exec_cell`（11）处理运行中、已完成与折叠输出，`pager_overlay`（6）提供独立文本浏览和覆盖层。 |
| 状态、提示与反馈 | `status`（37）、`status_indicator_widget`（6）呈现账户、模型、用量和活动，`statusline_provider`（6）提供自定义状态栏来源，`backend_banners`（2）承载后端横幅，`notifications`（3）投递通知，`tooltips`（2）显示提示。 `analytics`（88）用于用量和任务面板。 |
| 配置、登录与会话管理 | `onboarding`（52）组织账户与初次使用交互，`config_panel`（25）负责终端设置面板，`external_agent_config_migration`（15）展示迁移流程，`resume_picker`（10）搜索和选择历史会话，`session_lock`（4）处理会话使用锁及交互。 |
| 辅助输入与轻量交互 | `clipboard_copy`（11）、`clipboard_paste`（9）提供多平台剪贴板及文本/图像处理，`ide_context`（4）承接 IDE 选择上下文，`dot`（25）、`reactive`（2）处理局部交互和可响应状态，`empty_state_animation`（6）、`pets`（10）处理空态和终端陪伴显示。 |
| 视觉回归 | `snapshots`（214）提供根级黄金快照，各子模块另有自己的快照与测试。 `codex-rs/tui/tests` 提供集成、VT100、改宽和辅助功能测试，`codex-rs/tui/tools/ui_tree` 将可观察输出做成审查报告。 |

根级文件中，`app_event`、`app_command`、`app_server_connection` 是调度与接入边界。`startup_*`、`session_*`、`worktree_*`、`model_*`、`permission_discovery`、`security_setup` 等承担启动、备份、配置和平台交互。`diff_model`、`diff_render`、`get_git_diff`、`command_output`、`tool_output`、`insert_history`、`transcript_reflow`、`table_detect` 负责聊天路径中可独立验证的投影或读取。`width`、`wrapping`、`line_truncation`、`text_selection`、`rendered_selection`、`footer_hint`、`key_hint`、`sidebar_tab_strip` 提供几何和交互辅助。`dot`、实时语音或产品集成路径的依赖条件另由其模块判断。

## 能复验的已有测试

以下是已定位的测试和快照。本次交付依据源码与快照的静态核对，未执行 Rust 构建或 Cargo/nextest 测试。

| 场景 | 现有定位和建议复跑方式 |
| --- | --- |
| 文件、标签、阅读位置和键位 | `codex-rs/tui/src/app/sidebar_document_tests.rs:21`、`:93`、`:802`、`:887`、`:1004` 覆盖隐藏侧栏恢复、用户阅读、变窄时保留选择、临时读取错误和二进制。配置好项目 Rust 工具链后，从 Codex 根目录运行 `just test -p codex-tui --lib document_preview_scenario`。 |
| Git diff 异步刷新 | `codex-rs/tui/src/app/sidebar_document/diff_tests.rs:36`、`:146` 检查只有最新请求更新同一标签、长差异在缩放与刷新后的最后 hunk。用 `just test -p codex-tui --lib slash_diff_opens_one_reader_and_only_the_latest_result_updates_it`。 |
| 主题、宽度和代码 diff | `codex-rs/tui/src/diff_render.rs:1538`、`:1666`、`:1770`、`:1821`、`:1840`、`:2083` 覆盖 hunk、长行、主题和颜色层。三个 gallery 宽度是 80×24、94×35 和 120×40。可运行 `just test -p codex-tui --lib diff_render::tests`。 |
| 原生滚动、长会话 resize 与实时对话 | `codex-rs/tui/tests/suite/vt100_history.rs:42` 与 `codex-rs/tui/tests/suite/resize_reflow.rs:19`、`:183`、`:311` 分别检查虚拟终端历史写入，以及 tmux 下 resize 后的输入区与滚动锚点。跑 resize 前准备对应 PTY/tmux 环境。 |
| 独立的布局正确性 | `codex-rs/tui/src/ui_tree/AGENTS.md` 和 `codex-rs/tui/src/ui_tree/README.md` 要求文本、样式、链接、几何均可检查。fixture 用固定尺寸和颜色捕获 terminal cell，并有和 React 观测对照的管线，检查裁剪、非零视口原点、重新测量与回到原尺寸。运行 `just test -p codex-tui --lib ui_tree::visual_fixture_tests`，用现有 `ui_tree_review.py` 生成报告。 |

测试策略值得分两层借鉴。文本快照容易看出布局变化，单元格断言能检查绿色删除背景误用、行号对齐、链接范围和宽字形裁剪等文本快照看不见的错。改动快照后继续使用独立行为断言，例如等待文件更新时仍需验证焦点、已打开标签和阅读位置。这也是本地源码对 UI 质量最强的启示之一。

## Nano/OpenTUI 的采用顺序

Nano 已有稳定消息 ID、OpenTUI Markdown 控件、审阅收据、Git 差异、文件选择和执行终端。审阅支持已暂存、未暂存、未跟踪与向草稿添加审阅建议，ConPTY 有从安装产物打开审阅的夹具。相关基线见 Nano `src/ui/terminalTranscript.ts:78`、`:191`、`src/ui/terminal.ts:852`、`:902`、`src/ui/controller.ts:2090`、`src/agent/sessions/review.ts:7`、`src/ui/terminal.test.ts:1086`、`src/ui/terminal.integration.test.ts:365`。

1. **先把转录做成可信时间线。** 让同一个工具调用 ID 的意图、等待审批、运行、退出、失败和部分成功进入同一条活动。开始时给短标题，完成后给退出状态和少量关键输出。保留助手话语与真实执行证据的来源区分，空白轮次和中断也有可解释的状态。定向验证命令回包乱序、重复等待、取消时审批关闭、失败和部分 patch 的画面。
2. **在执行记录里增加可展开 patch。** 使用 Nano 已确认的文件变更与 operation 记录，显示路径、增删数量、旧/新行号、状态和有限上下文。一条行内活动对应当时操作，现有 `/diff` 持续读当前工作树，`/review` 保留验收和批注入口。先做可读的语义底色和符号，再验证现有 OpenTUI 主题下的代码颜色、截断与链接。以同一个 patch 比较普通终端、窄屏、无颜色和长中文路径中的可读性。
3. **给成品文件一个并排阅读入口。** 在可信工作区链接和现有文件选择器上加入文本/Markdown 预览。宽屏并排、窄屏单独阅读，能返回原会话和原阅读位置。预览加载及刷新以会话、工作树、路径、请求版本配对，失败可重试且保持原输入焦点。仅当出现文件反复变化且用户需要随读的证据，再增加工作区变更通知。首批验收 Windows 本机的中文路径、带空格路径、保存导致原子替换和只读权限。
4. **逐步加阅读器能力。** 先保证快捷键归属、链接打开、关闭、返回和 rerender 锚点，再做跨文件标签、查找和活动跳转。先用 Nano 的品牌和术语设计对话记录、侧栏与主题，复用交互语义和验证方法。

首轮实验使用固定回环事件和独立 Git fixture，记录一条对话的按键到首帧、同一活动条目是否重复、检查输出是否能追至失败证据、窄屏返回后光标/阅读锚点、无颜色终端的增删可辨性。以使用实际过程完成「打开补丁、检查命令、阅读产物、返回输入」作为整体通过条件。
