# M3.5 对话时间线与工具步骤验收

2026-12-12，Windows x64，Node 26.15.0，Git 2.55.0.windows.5。基线为 `b6d3951`，验收对象为此后的本地工作区。对应[实施路线图](../nca-coding-agent-implementation-plan.md#m35--p1-对话时间线与工具步骤)和[使用说明](../usage.md#对话时间线和工具步骤)。

## 一次编辑在终端里的顺序

[字符帧用例](../../src/ui/timeline.test.ts)从模拟 Chat Completions 的 SSE 增量开始，经过真实 SDK、控制器、工具调度、会话日志和 OpenTUI 渲染。内存工作区里有一个内容为 `old` 的文件。测试命令只有在补丁把它改成 `new` 时才返回 0。

| 时点 | 验收结果 |
| --- | --- |
| 正文甲后出现两条工具调用 | 正文固定在 `readFile`、`applyPatch` 之前。执行意图复用相应的展示位置。 |
| 命令完成，正文乙已显示，网关仍未关闭 | 124×38 字符帧按用户、正文甲、读取、补丁、`verify`、正文乙排列，每项一次。连续按两次 Enter 保留「草稿」。 |
| 网关关闭 | 再次检查字符帧，尾段只出现一次，草稿仍在。全程 3 次请求。展开详情可见作业、工作区、耗时和实际测试输出。 |
| 释放原会话后以精确 ID 重开 | 六条消息逐项相等。没有重发请求或重新运行命令。 |

[终端按键测试](../../src/ui/terminal.test.ts)另测只读组、单行详情、审批接管与退回、编辑焦点和上滚。特意让视口上方的一条历史命令收到长退出码，标题折成两行，同时在下方追加流式正文和失败结果。复现过视口偏移一行，现以仍可见的原记录为锚点，验收时前六行逐字符不变。Ctrl+End 回到底部后能看到新的正文和退出码。

## 从 Codex CLI 借鉴的边界

参考本地 Codex CLI `68a2a735ea` 的 `codex-rs/tui/src/chatwidget.rs` 中 `flush_active_cell`、`flush_completed_tool_activity`，以及 `codex-rs/protocol/src/items.rs` 的 `TurnItem` 和 `CommandExecutionItem`。沿用 Nano 的执行授权、Markdown 组件和会话存储。[上游交互研究](../codex-cli-study/02-tui-and-interaction.md#从用户按下-enter-到交付记录)说明了选择这些边界的原因。

1. [SessionRuntime](../../src/agent/sessions/runtime.ts) 接收输入后再落位用户记录。工具派发前，`tool.started` 带上这一段稳定正文。正文增量仅在内存中更新，取消或失败时可保留明确标记的部分内容。
2. [ConversationTimeline](../../src/agent/sessions/timeline.ts) 在首次出现时确定位置。用轮次、逻辑步骤和批内序号定位调用，用请求尝试和 `toolCallId` 校验来源。实际操作用轮次和 `operationId` 更新，作业 ID 用于匹配退出及查询。后到的「运行中」不能覆盖已确认终态。
3. 只读查询和没有进入执行层的拒绝用 `tool.finished` 保留展示结果。真实操作直接读取 `operation.started`、`operation.finished`、`job.finished`。请求补丁与后端确认的修改目标分别显示。实际编辑前后的 diff 在 M3.6 补齐。
4. [终端控制器](../../src/ui/controller.ts) 缓存未变动的行，[转录组件](../../src/ui/terminalTranscript.ts) 维护展开、选择和滚动。只有新的稳定条目或状态变化才需要重算工具组。正文逐字更新复用已有行。

本次历史验收时按需启用 v5。后续[格式调整](runtime-and-state.md#r3--p0-持久化版本和恢复)已统一为整份 v5 日志，移除了跨版本回放。单条新预览按 UTF-16 码元限制工具输入 4,096、工具结果 12,288、工具前正文或未完成尾段 32,768。切片保留首尾和截断提示，避免破坏代理对。时间线隐藏 `writeStdin.chars`。这些限制适用于展示预览，原有执行收据和模型历史各自遵守原存储边界。

[磁盘回放](../../src/agent/sessions/store.test.ts)分别在登记工具后尚未执行、文件已变但收据尚未落盘时重开。两种情况均显示待核实，保留文件现场，不推断成功。作业先结算再收到启动结果时仍保留退出码。另用[真实 ConPTY](../../src/ui/terminal.integration.test.ts)验证写入前后强制结束、网关断开后恢复、计划修订与宿主审批。

## 工具和请求对照

[同名实现夹具](../../src/eval/multi/exploration.test.ts)在相同内存工作区走 `runAgent`，固定回环网关的调用策略。两组均须从实际发出的 Chat Completions 请求中找到正确实现、调用者和邻近测试，且均未写文件。

| 固定策略 | 至首次具备完整定位证据的请求数 | 累计工具正文 UTF-8 字节 | 未加过滤的内容扫描 |
| --- | ---: | ---: | ---: |
| 字面量搜索，再读取四个同名候选 | 3 | 5,248 | 1 |
| 同批 `findFiles` 和带 glob、1 行上下文的 `searchFiles` | 2 | 1,080 | 0 |

统计包含模型请求中重复发送的工具正文，排除系统提示、用户输入和工具声明。两组运行同一候选代码，控制的是调用策略。该结果不能推算真实模型选对工具的概率、总 token 成本或跨版本成功率。

- **T3**　[文件测试](../../src/agent/execution/files.test.ts)覆盖普通目录、Git 子目录、中文路径、忽略项、二进制、不可读项、取消和错用游标。只读 `readGit` 区分已暂存、未暂存、未跟踪，查询前后 Git 索引字节一致。搜索会报告跳过的超长行，`readFile` 可以按 `nextLine` 和 `nextColumn` 分片续读。
- **R5**　[请求测试](../../src/agent/runAgent.test.ts)和[上下文测试](../../src/agent/context/contextWindow.test.ts)核对编码指导、切换模型、相同失败提示、剩余额度、压缩后回查和错误片段。作业结果发送给模型时单项预览 8 KiB，同批工具正文上限 32 KiB。已过期或未捕获的输出无法由预览恢复。
- **T5**　[受控作业](../../src/ui/controller.test.ts)在不同步骤复用同一个调用 ID。后启动的命令先退出 0，早一轮的命令在下一轮中退出 7。每次只改对应行，重开后下一次用户请求携带晚到结果，再下一轮不重复。前台已直接交付的终态不再追加通知。最多保留最近 8 个待交付通知，时间线保留各自的记录。
- **等待策略**　[`writeStdin`](../../src/agent/execution/jobs.test.ts) 的 `waitForExit=true` 默认等 60 秒，最多 15 分钟，仍受轮次预算和取消控制。等待期间模型请求为零。软等待结束仍无终态时，[调度器](../../src/agent/tools/dispatch.test.ts)跳过同批后续依赖操作并返回配对结果。
- **V1**　[进度测试](../../src/agent/sessions/progress.test.ts)覆盖批准版本、撤回前置步骤、跨轮继续、分支变化和同 HEAD 修改。初版按批准计划的顺序建立前置关系，`updateProgress` 只能报告当前版本的步骤。每步最多关联 8 个文件，共用 16 页复核预算。不可完整读取时退回阻塞。未关联文件的完成状态来自模型报告。验收项保留独立的未验证状态，V2 再关联检查证据。

## 复跑与结果

在已安装锁定依赖的仓库根目录执行下列命令。

```sh
pnpm check
pnpm build
pnpm exec node --experimental-ffi --import tsx --experimental-test-module-mocks --test src/ui/timeline.test.ts src/ui/controller.test.ts src/ui/terminal.test.ts src/agent/sessions/store.test.ts src/eval/multi/exploration.test.ts
pnpm test
git diff --check
```

本次在工作区运行静态检查、构建与差异检查。Windows 全量测试使用仓库外的独立可写副本，以避开工作区的完整性级别对临时目录和 ConPTY 的影响。依赖按锁文件离线安装，`src` 和 `evals` 下 177 个文件逐个比对 SHA-256 一致。共 268 项，266 项通过，0 失败，2 项 Linux 文件系统专用测试跳过。9 项名称包含 ConPTY 的测试均通过。

仓库的 ESLint 配置只包含 `src`。本次对改动的 49 个 `src` 文件另跑零告警检查，全部通过。用临时配置把同一套规则扩展到 `evals/agent-multiturn.test.ts` 时，基线和候选各有相同的 16 项既有问题，改动行没有新增问题。保留原测试文件中与本次无关的内容。

按 [V0 复跑命令](m34-evaluation.md#离线复跑)测试 `windows-version` 和 `session-title`，两题均得到 `passed` 和 `rejected`。反例分别命中版本来源错误和小写筛选无法选中 Beta。执行器摘要为 `1b41e94fb2a959816f398c9ea71e267eda1d1e9ab04a577d4c0c1d53f183f33c`。

**长历史观察**　在同一进程用 OpenTUI 测试渲染器创建 20 个 120×36 视口，每个载入 100 组用户、工具、助手消息。计时从构造转录组件开始，至第一次 `renderOnce` 完成。每个视口再向末段连续追加 5 个字符，每次单独渲染。首帧 20 个样本的 P95 为 25.73 ms，增量重绘 100 个样本的 P95 为 0.63 ms。该观察不包含 CLI 启动、磁盘读取、实体终端传输或模型时间，作为后续比较基线使用。

本轮未调用外部模型，未覆盖 Linux 实机、安装包升级或普通账户图形界面。真实模型独立完成率与发行验收仍分开记录。
