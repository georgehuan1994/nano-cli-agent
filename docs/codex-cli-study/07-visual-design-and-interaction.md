# Codex CLI 的配色、排版与交互设计

2026-12-12　·　[工程研究总览](../codex-cli-research.md)　·　[早期终端研究](02-tui-and-interaction.md)　·　[Nano M3.6](../nca-roadmap/m36-evaluation.md)

**先让用户读懂一屏，再决定要不要多开一栏。** Nano 已经有与样图相同的提问底色、输入底色和选中蓝。差距在于同一颜色在什么时候出现、什么信息值得占一行，以及用户离开输入区后能否一眼认出下一次按键会作用在哪里。

| 用户当下要解决的问题 | 从三张图里能学到什么 | Nano 最值得先做的调整 |
| --- | --- | --- |
| 做完了什么，哪句话最重要 | 图 1 把结论、加粗标签、路径与链接分成四种阅读线索 | 让标题、强调和列表真正渲染出层次，短链接不要重复占一行 |
| 到底改了哪几行 | 图 2 在文件名下面直接露出几行实际代码。底色表示增删，前景仍读得出语法 | 已确认写入时给短预览。失败、冲突、待核实始终先显示 |
| 看历史时还能继续做什么 | 图 1、2 将回到底部放在输入框上沿，图 3 把操作提示交给左栏 | 阅读位置、键盘焦点和当前会话分别记录，切焦点不清草稿 |
| 为什么宽窗仍显拥挤 | 图 3 放着项目列表，右侧仍能读一张表。Nano 的宽窗对话区在 96 列停止增长 | 先收短常驻摘要和表框，再将多出的宽度交给代码与文件阅读器 |

![用三张截图中的实测颜色重绘的焦点切换和行内代码差异](assets/07-focus-and-diff.svg)

*图中为合成任务，重绘仅解释视觉关系，不代表 Nano 已实现。正文的图 1、2、3 按用户提供的原图顺序编号，依次为提交总结、补丁和项目列表获焦。原始截图含其他项目和会话，未收录进仓库。*

## 一、怎么核对这三张图

- **画面证据**。三张 Windows Terminal PNG 均为 2124×1067。排除标题栏和窗框，用纯色区域连续像素测量底色，局部统计字形中反复出现的实色，排除抗锯齿边缘。坐标以整图左上角为原点。三幅都是离开底部时的视图，不能据此确定首次启动、浅色主题或工作中的全部状态。
- **版本证据**。本机 `codex --version` 返回 `0.177.3`。主依据为 [OpenAI 发布标签 rust-v0.177.3](https://github.com/openai/codex/releases/tag/rust-v0.177.3) 对应的 `58a34cdec0`，下文 Rust 链接固定到此标签。另核对本地开发树 `68a2a735ea`。两者有文件和行号差异，不能简单按提交日期替换。截图没有显示 CLI 版本号，页脚的模型名也不能确定构建版本。
- **Nano 证据**。基线为 `main@8a3e6f3`，含 M3.6。直接挂载现有 OpenTUI 组件，用合成消息读取字符帧、坐标和样式片段。没有调用模型、加载私人会话或更改产品代码。Codex 的按键及边界行为依据源码和上游测试阅读，未实机逐键重放。以下改进目标均为建议，尚未进入验收结果。

### 从像素还原终端空间

截图中的连续色块以 14 px 为一列、28 px 为一行整齐对齐。按此推算，正文网格约 150×35。这个窗口的总格数约为 Nano 默认 80×23 的 2.85 倍。比较时要把屏幕尺寸和布局效率分开。

| 实测对象 | 原图像素范围（含首尾） | 换算 | 读图要点 |
| --- | --- | --- | --- |
| 左栏当前条目 | 图 1、3，x 42–531，y 493–548 | 35 列 × 2 行 | 第一行标题，第二行状态和分支。焦点切换没有改变位置 |
| 对话区有色行 | 图 1 提问和图 2 diff，x 588–2085 | 107 列 | 同一左边界容纳事件、文字和代码，正文在标记后约 2 列开始 |
| 已发送的用户消息 | 图 1，y 381–464 | 3 行 | 单行问题上下各留一行，与助手段落拉开距离 |
| 贴顶的用户问题 | 图 3，y 73–100 | 1 行 | 与源码的回溯题头形态一致，不必在滚动中反复占 3 行 |
| 回到最新 | 三图，x 1162–1497，y 885–912 | 24 列 × 1 行 | 居中靠着输入区，下一步操作离光标很近 |
| 草稿和底栏 | 三图，y 913–996、997–1052 | 3 行 + 2 行 | 即使输入区失焦，布局仍保留原位。其上方还有约 29 行用于阅读，含可能出现的题头 |

左栏实际着色宽 35 列与源码中 36 列的默认面板并不矛盾。列表内部给最后一格留白，面板外还有分隔线和间隔。像素值描述这台终端，产品布局应按字符显示宽度计算，不能把 14 px 写进布局规则。[左栏行布局](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/app/agent_center/rows.rs#L1-L54) · [工作区分栏](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/app/conversation_workspace.rs#L45-L49)

## 二、颜色各自回答什么问题

### 1. 画布、输入与焦点

图 1 与图 3 是很好的对照。观察同一会话所在的左栏和同一个输入框，可把焦点变化与内容变化分开。

| 角色 | 图 1、2 对话获焦 | 图 3 左栏获焦 | 作用 |
| --- | --- | --- | --- |
| 画布与正文 | `#0C0C0C` / `#CCCCCC` | 相同 | 给大段文字稳定的底，减少大色块反转 |
| 当前会话 | 底 `#171717`，字 `#8A8A8A` | 底 `#63A8F8`，字 `#00002E`，加粗 | 持续告诉用户当前会话在哪里，只有接收导航键时强选中 |
| 草稿 | `#292929`，有占位文字和光标 | `#171717`，空稿占位文字消失 | 失焦时保留几何位置，降低输入邀请的强度 |
| 已发送提问 | `#323232` | `#323232` | 用户说过什么与此刻能输入什么保持区分 |
| 会话页脚 | 模型 `#F6E2B7`、路径 `#ABDFA7`、标题 `#89DCEB` | 统一弱化到 `#666666` | 左栏接管快捷键，原处保留上下文 |
| 返回底部 | `#63A8F8` 字 / `#292929` 底 | 仍可见 | 阅读位置与键盘焦点是两件事。图 3 仍离底，但左栏的 Esc 提示是返回 |

**这些灰阶可以从终端背景算出。** 对这组深底，每通道取 `floor(前景 × 权重 + 背景 × (1 − 权重))`。背景 12 向白色混合 16% 得 50，混合 12% 得 41。再把 41 按 40% 混回背景得到 23，依次对应 `#323232`、`#292929`、`#171717`。浅底改向黑色混合 2% 和 4%。判断浅底使用加权通道值，检查对比度另用线性相对亮度。仅凭深色图反转颜色会丢掉这两种不同目的。[颜色运算](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/color.rs#L1-L15) · [提问](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/style.rs#L85-L114) · [静默面板](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/style.rs#L229-L241) · [输入区](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/style.rs#L357-L372)

默认深底强调蓝与选中蓝在这里相同。浅底的强调前景改用 `#1C64C8`，选中填充可用 `#A4CDFB`。选中底和画布对比太低时另选底色，低色能力可用反显。某些前景可以由主题覆盖。Windows 探测有时间上限，Windows Terminal 下不能假设控制台宿主读到的色板就等于最终显示的色板。[选择与可读性](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/style/contrast.rs#L18-L125) · [终端探测](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/terminal_capabilities/terminal_probe.rs#L23-L32) · [Windows 处理](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/terminal_capabilities/terminal_probe/windows.rs#L47-L97)

### 2. 结构色、身份色与状态色

| 原图角色 | 实测色 | 语义和误读风险 |
| --- | --- | --- |
| 图 1 结论里的加粗文字、列表标签 | `#F38BA8` | 这里是 Markdown 强调，即使在报告成功也出现粉色。不能据此判断错误 |
| 图 1 分支、哈希、文档相对路径 | `#A6E3A1` | 行内代码或路径。绿色不保证可点击，也不表示验证通过 |
| 图 1 列表圆点 | `#94E2D5` | 独立于列表正文与加粗标签，眼睛可以沿一条竖线逐项扫读 |
| 图 3 三级标题、表头 | `#F9E2AF` | 类似颜色，不同字形。标题有 `###` 和粗斜体，表头有粗线 |
| 图 1 PR 链接与子 Agent 链接 | `#89B4FA` 与 `#63A8F8` | Markdown 链接和应用内动作来自不同路径，均有下划线，链接目标仍须单独记录 |
| 图 2 关键字、方法、普通代码 | `#CBA6F7`、`#89B4FA`、`#CDD6F4` | 语法前景跨增删色带保持可识别。相同色相在不同上下文承担不同任务 |

Codex 将界面样式和语法主题分开处理。无有效覆盖时，深色或未知背景的默认语法主题为 Catppuccin Mocha，浅色为 Latte。样图与 Mocha 色值吻合，无法推断用户配置。`/theme` 选择器让真实代码和 diff 参与预览，取消恢复进入前的主题。预览空间不足会改为上下排布。Nano 在 [M4.4](../nca-coding-agent-implementation-plan.md) 加自定义偏好前，就可以先补齐文字及状态的语义样式。[主题解析](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/render/highlight.rs#L204-L242) · [主题预览](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/theme_picker.rs#L1-L22) · [取消回滚](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/theme_picker.rs#L370-L401)

左栏的彩色标题还有一套规则。完整线程 ID 通过 FNV-1a 散列到主题候选色，同主题下重排后可认出原会话，也可能撞色。状态栏可以复用同一会话色，模型、路径等其他色彩适度降低饱和度。`○/●` 表示已读或未读，`Ready` 对应空闲，`Inactive` 也可能只是尚未加载。等待审批或回答等情形另归入 `Needs you`。**身份、未读、运行和验收必须分别表达。** [身份色](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/thread_color.rs#L22-L79) · [页脚颜色](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/bottom_pane/status_line_style.rs#L85-L179) · [未读标记](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/style.rs#L33-L50) · [任务状态](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/app/agents_overview_view.rs#L75-L106)

### 3. 不宜照抄的低对比度

按 [W3C 对比度计算方法](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html) 比较实色像素，以下为近似值。用 4.5∶1 作为 Nano 需要读清的常规文字设计目标，并不对整个终端作无障碍合规判定。

| 前景与实际底色 | 对比度 | 设计判断 |
| --- | ---: | --- |
| 正文 / 画布，选中文字 / 选中蓝 | 12.18∶1，8.16∶1 | 主体、当前目标清楚 |
| 弱字 `#666666` / 画布，输入占位字 / 输入底 | 3.41∶1，2.53∶1 | 时间可以退后。唯一的操作提示、审批理由和错误不能这么淡 |
| 代码 `#CDD6F4` / 增行、删行 | 8.52∶1，9.44∶1 | 用底色编码增删给语法留出了前景 |
| `+` `#13A10E` / 增行，`−` `#C50F1F` / 删行 | 3.60∶1，2.25∶1 | 符号仍需针对实际行底单独校色，尤其是删除行 |
| 弱行号 / 增行、删行 | 2.15∶1，2.38∶1 | 阅读差异时行号是定位工具，Nano 可提高其对比度 |

上述增删符号实测于图 2 的 x 692–719、y 157–212。这类 ANSI 颜色受终端色板影响。Nano 同一深底上已有的 `#7F7F7F` 弱字约 4.89∶1，建议保留。无色模式下用箭头、下划线、反显、`+/-` 与状态文字提供等价线索。

## 三、对话为什么有层次

### 1. 一屏里有三种阅读速度

**先找锚点。** 图 1 的用户提问是一条满宽色带，普通助手消息只在第一行有一个小圆点。动作行的动词和结果从相同的正文列开始。空一行表示换事件，列表内部按单行排列。图 3 中一串子 Agent 活动的动词相对稳定，变化的是带下划线的目标。快速扫读时不必逐条分辨边框或角色标签。

**再找结果。** 图 1 的提交总结值得单独拆开。列表标记给出纵向起点，加粗标签用来横向定位，哈希和分支名用代码色，统计值和说明回到正文。图 3 的表格也有同一逻辑，表头使用暖色加粗，列间留白，表头下用粗横线、数据行用细横线，各列横线在间隔处断开，无外框和连续竖线。对比表格时眼睛主要在同一列上下移动。

**最后核对证据。** 图 2 对文件路径和增删数保持短标题，让代码从固定列开始。存在多个文件时用 `└` 和缩进表达归属。隐藏区段用 `⋮` 提示跳跃。`Show details` 紧跟被折叠的对象，用户无需先离开现场再打开整个审阅页。图 3 同时暴露了代价，连续多条子 Agent 记录加空行可占近半屏，Nano 可以把相邻、已结束、无需动作的委派活动归并，始终保留失败和需要用户决定的步骤。

### 2. Markdown 的样式有明确分工

| 内容 | Codex 的处理 | Nano 应如何检验 |
| --- | --- | --- |
| 标题与强调 | 前缀 `#` 保留。H1 粗体和下划线，H2 粗体，H3 粗斜，H4–6 斜体。强调、粗体、列表符号分别取样式 | 对同一段中文混排文本，自然段、标题、列表、加粗分别断言前景、字形和换行。没有斜体时仍能定位标题等级 |
| 路径、代码和链接 | 本地文件标签与目标不同时可露出可核对的相对路径。同名时避免重复。渲染位置和实际目标另行关联 | 把 `src/a b.ts:42`、同名文件、长 URL、普通代码放在一起。换行后仍能认出目标，复制不会把展示标记当进路径 |
| 表格 | 给短状态列留足辨认空间，把长路径、说明放到可换行列。内容挤到难以比较时转成逐条键值，判断还考虑单元格换行代价 | 同一宽度下分别输入短状态表和长中文说明表，不要求两者采用同一种布局。切换显示后仍能复制完整内容 |
| 流式更新 | 未完结末块允许继续改变，列表间距随定稿稳定。已完成的 Markdown 可按宽度和主题复用结果 | 将标题、链接、代码围栏、表头分隔线从字符中间分段送入。对照一次性最终渲染，检查内容、样式、链接范围和滚动位置 |

源码可对照 [Markdown 样式](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/markdown_render.rs#L185-L223)、[标题](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/markdown_render.rs#L938-L958)、[本地文件目标](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/markdown_render.rs#L2435-L2517)、[表格退化条件](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/markdown_render/table_key_value.rs#L18-L100)、[流式末块](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/markdown_render/streaming.rs#L19-L56)、[定稿缓存](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/history_cell/markdown_render_cache.rs#L13-L52) 和 [表格复制](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/markdown_copy/table.rs#L266-L312)。

### 3. 折叠保留了哪一层信息

| 层次 | 图中能看到 | 何时需要向下看 |
| --- | --- | --- |
| 一轮工作 | `Worked for`、用时、时刻、展开箭头 | 要找某个决定或中间过程。时长只回答花了多久 |
| 一组命令 | 数量和代表性标题，如图 2 底部的 `3 tool calls` | 想看逐条调用。代码还为满足条件的成功执行和探索生成专用摘要 |
| 一次补丁 | 文件动词、路径、各自增删数和少量预览 | 想看完整 hunk。补丁保留自己的展开入口，避免被通用命令汇总吃掉 |
| 一行代码 | 行号、符号、语法、跳段提示 | 想追源文件或核对长行。省略的范围需要能被发现 |

紧凑模式每个文件最多给 **3 个渲染行**。折行和 hunk 跳段都会花掉额度，并非固定三行源代码。上下文可参与语法分析而不消耗紧凑预览行。完整视图按显示列折行，续行延续样式，不重复行号和增删标记。图 2 的新文件标题写着 `+61`，下方只显示 3 行，正好说明统计与预览长度必须独立。[轮次与命令归组](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/transcript_view/turn_details.rs#L137-L159) · [补丁和结算条件](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/transcript_view/turn_details.rs#L224-L319) · [预览上限](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/history_cell/activity_preview.rs#L7) · [文件级调用](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/history_cell/patches.rs#L47-L54) · [hunk 渲染](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/diff_render.rs#L603-L726) · [折行](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/diff_render.rs#L855-L966)

**Nano 应保留自己更严格的证据边界。** 请求补丁、当次实际写入、本轮净变化、当前工作树、此刻文件内容有不同时间点。可以共用一套排版和语法着色，标题要明确来源。预览从 `operationId` 对应的证据生成，不能重读今天的文件给昨天的历史补全差异。旧证据不完整时显示“仅摘要”“已截断”或“写入待核实”，并指向可复查的入口。[M3.6 证据范围](../nca-roadmap/m36-evaluation.md#编辑与三种差异)

### 4. 代码差异如何兼顾语法与变化方向

图 2 的同一行有三层。底色铺到行尾，行号和 `+/-` 在固定列上，关键字、方法、字符串和注释保留语法前景。红色行中也会出现绿色字符串。**删除、报错、当前选中是三个独立的信号**，把整行字染红就会损失后两者的辨认空间。

| 终端条件 | Codex 的策略 | Nano 可采用的边界 |
| --- | --- | --- |
| 真彩色 | 主题可覆盖增删底色。默认暗底增删为 `#213A2B` / `#4A221D`，浅底为 `#DAFBE1` / `#FFEBE9` | 先确定实际行底，再校正语法、行号和符号对比度。选中时在行首加定位标记，避免整行改成单一前景 |
| 256 色 | 深色增删背景使用 22 / 52，浅色用 194 / 224 等色阶 | 在量化后重新检查对比。色带不可靠时保留文本语义 |
| 16 色、未知、无色 | 低色能力不依赖整行背景，行号、符号仍能表意 | 无色模式不让表框或选中行重新引入固定颜色，失败有明确文本 |
| 很长的代码 | 高亮有独立保护，涉及 512 KiB、1 万行、单行 4 KiB 等阈值 | 先退普通文本，再按证据预算截断。不要把“未高亮”误报成“未写入”或“证据缺失” |

[真彩与 256 色常量](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/diff_render.rs#L59-L79) · [实际着色与回退](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/diff_render.rs#L1154-L1228) · [高亮预算](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/render/highlight.rs#L657-L704)

## 四、交互如何保护阅读现场

### 1. 焦点、选择与滚动可以分别变化

图 1 至图 3 能同时观察到三种独立状态。当前会话相同，键盘焦点从对话变到列表，对话都没有跟随到最底。原图不是连续录屏，无法断定用户是点击、滚轮还是按快捷键进入这些状态。

| 操作与前置条件 | Codex 中的可见响应及约束 | 对 Nano 的含义 |
| --- | --- | --- |
| 打开或聚焦项目列表 | 工作区默认前缀下 `Ctrl+X` 后按 `A` 可进入，`C` 回输入，`S` 到已可用的侧栏。键位可改。焦点方展示可操作提示，另一方弱化 | 把“选中的会话”和“正在接收键盘的区域”分开。只有真正打开另一会话才切换上下文 |
| 在未聚焦区域滚动 | 滚轮可滚动所在区域。按下可换焦，拖动、松开需考虑按下时的区域。左栏点击按线程 ID 在当前可见列表重新定位 | 滚轮浏览文件不应夺走输入光标。实时重排时不能按过时行号打开另一会话 |
| 上滚查看历史 | 真正移动才暂停跟随。仍看得到尾行时不用显示回底。扩窗露出尾行也可以隐藏控件，窗口变化本身不算新活动 | 除 `follow` 外要记录阅读锚点、尾部可见性、新活动。后台进展只更新原位置 |
| 离底后有新活动 | 在原有空隙中放回底按钮，空间缩小时缩为短标签或箭头。选择、查找、复制反馈会暂时让它让位 | 重新利用空隙，避免提示本身把最后一行挤出视口。隐藏后必须移除鼠标热区 |
| 看活动详情 | 默认 `F4` 先找最后一个可见的可展开项，方向键移动，左右收放，Enter 切换，Esc 退出活动焦点。普通输入回到草稿 | Nano 现有 Alt 组合键可保留。优先补局部操作提示、可见焦点和回到草稿的路径 |
| 重新到最新 | 离底、输入确实为空、无弹层、未进入回溯等条件同时成立时，普通 Enter 可返底。Esc 也有上下文保护 | Nano 已有 Ctrl+End 与鼠标入口。先避免 Esc 与中断、返回、关闭相冲突，不能直接照搬图中文字 |

[工作区前缀](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/keymap/chords/leader_defaults.rs#L32-L79) · [左右栏路由](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/app/conversation_workspace.rs#L287-L337) · [行命中](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/app/agent_center/navigation.rs#L278-L305) · [跟随控件](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/transcript_view/follow_control.rs#L21-L105) · [输入上方的空隙](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/transcript_view/composer_gap.rs#L19-L107) · [活动导航](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/transcript_view/disclosure.rs#L225-L326) · [Enter 条件](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/app/owned_transcript.rs#L1765-L1772) · [Esc 条件](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/transcript_view/input.rs#L610-L617)

图 3 顶部还有一个容易忽略的细节。查看长结果时最初的要求可能早已滚出画面。Codex 会尝试在顶部重现一行相关问题。可读区至少 4 行、宽至少 16 列，取问题前 512 个字符，去控制字符、合并空白再截断。预留这一行后再算一次视口，若撞到原问题则撤回。点击可回到原记录。Nano 可以把它做成视图投影，避免重复写历史、复制、搜索或给模型再发一次原问题。[题头生成](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/transcript_view/prompt_header.rs#L24-L71) · [重新布局](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/transcript_view.rs#L350-L393) · [点击定位](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/transcript_view/input.rs#L419-L433)

### 2. 输入区的可靠性也在影响观感

- 焦点移开时，空输入不再邀请输入，底色变静默，状态行去色，提示归当前面板。再回来时草稿、光标和操作对象能对上。[输入显示](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/bottom_pane/chat_composer.rs#L5070-L5137) · [页脚失焦](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/bottom_pane/status_line.rs#L150-L202)
- 普通正文下 Enter 直接提交，运行时 Tab 可排队，空闲时 Tab 可发送。补全、弹层和 `!` 命令另有路由。只接受新的按下事件可防止按住 Enter 在弹层消失后连带发送原草稿。异步粘贴还要确认原线程、原草稿和光标仍匹配。[输入协议](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/bottom_pane/chat_composer.rs#L14-L30) · [提交语义](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/bottom_pane/chat_composer.rs#L163-L177)
- 用户离开底部时，记录身份和内容偏移比绝对屏幕行号可靠。工具由运行中转为已完成、合入新组、折叠或重排时，展开和焦点跟着原成员走。否则视觉上会出现“我刚展开的命令突然变成另一条”。[展开与锚点](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/transcript_view/disclosure.rs#L385-L459)

### 3. Command Center 适合多大的窗口

左栏由项目路径、会话数量、标题、状态与分支组成。`All` 适合找现场，`Needs you` 适合找下一件需要人介入的事。窄列表在高度许可时将状态和分支放第二行，宽度达到 57 列可转列排列。标题色负责认人，焦点、未读、状态另有线索。长路径应优先保留能区分项目的末段。[列表阈值](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/app/agent_center/navigation.rs#L10) · [窄宽显示](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/app/agent_center/navigation.rs#L139-L156) · [选中样式](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/app/agent_center/rows.rs#L167-L204)

| Codex 布局条件 | 推论 |
| --- | --- |
| 左栏默认 36 列，间隔 2 列，对话至少 48 列 | 工作区左栏已打开时，达到 86 列才并排。更窄时聚焦的一侧占满可用区域 |
| 左栏可调整，宽度下限 24 列 | 能手动缩窄不等于初始并排阈值也变成 74 列 |
| 右侧预览依据扣去左栏后的区域判断，至少 100 列，还受保留模式、内容、嵌入区影响 | 默认左栏下 120 列只剩 82 列，三栏的宽度前提约为 138 列。达到宽度仍不保证自动打开 |

[左栏布局](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/app/conversation_workspace.rs#L94-L166) · [右侧面板条件](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/app/side_pane.rs#L149-L166) · [保留草稿、切焦与缩放的上游测试](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/app/agent_center_tests.rs#L1694-L1841)

**对 Nano 的取舍**。当前默认 80×23 更适合按需打开一个面板。120×32 先让对话与相关文件并排，项目列表暂收。超宽窗有稳定的跨项目切换需求时再试常驻左栏。应先在现有会话列表验证“当前、待处理、其他”的可辨识性，避免为了仿制截图同时引入三个常驻区域。

## 五、Nano 当前画面实测

### 1. 同一会话为什么在小窗看不全

用 `@opentui/core/testing` 的 `createTestRenderer` 挂载当前 [mountTerminal](../../src/ui/terminal.ts)，读取 `conversation` 的 `screenX`、`width`、`height`，再看 `captureCharFrame()` 与 `captureSpans()`。启用 Kitty 键盘模拟，主题传入背景 `#0C0C0C` 和前景 `#CCCCCC`。下面四行使用相同内容，未使用屏幕字体或真实终端的 OSC 回包。

合成样本为用户提问“实施下一阶段”，一次已完成的 `src/controller.ts` 单文件补丁 `+1 -1`，一段含加粗结论、PR 链接、两条列表、三级标题和两列短表的答复。当前轮状态 `completed`，一项已写入，无待核实项，无已结算命令，空草稿，跟随底部。底部占用会随审批、草稿、运行状态变化，以下不是全局常量。

| 窗口 | 实测对话区 | 左侧留白 | 可读高度占比 | 这时发生什么 |
| --- | --- | ---: | ---: | --- |
| 43×14 | 39×5 | 2 列 | 36% | 只能看到表格尾部 |
| 80×23 | 76×14 | 2 列 | 61% | 表占 7 行，列表还可见，开头的结论已滚走 |
| 120×32 | 96×23 | 12 列 | 72% | 宽度已达上限，长路径和差异仍可能折行 |
| 150×35 | 96×26 | 27 列 | 74% | 新增宽度主要进入两侧留白。图 1 同量级的宽窗在显示左栏时仍能画约 107 列 |

9 行由 3 行轮次摘要、1 行审阅入口、3 行输入、1 行身份、1 行提示组成。上限 `min(96, 终端宽度 − 4)` 适合控制长段文字的行长，对代码、横向对照表和分栏则有成本。建议把自然语言行长、代码可用宽度和工作区总宽度分别决定。无需让中文段落铺满 150 列，也无需让代码在 96 列提前折行。[布局与输入高度](../../src/ui/terminal.ts#L1643-L1663) · [摘要显示条件](../../src/ui/terminal.ts#L526-L540) · [摘要正文](../../src/ui/terminalReview.ts#L218-L239)

在 80×23 下有一项可直接验证的假设。普通成功轮的 4 行摘要与入口合成 1 行，能把对话区从 14 行增至 17 行。如果短表同时从 7 行降到 5 行，同一屏能再容纳 **5 行** 其他内容。这个数字是空间预算，不是已完成的优化。遇到审批、失败、证据缺失、待核实和已过期时优先保留警示，不能为了达到行数指标将它们藏进折叠区。

### 2. 已经配过色，为什么读起来还是平

Nano 的 [终端主题](../../src/ui/terminalTheme.ts#L137-L188) 已有基于宿主的明暗混色和对比度修正。[对话样式](../../src/ui/terminalTranscript.ts#L255-L278) 同时供应流式和定稿组件。检查配置时容易认为标题已加粗，实际渲染的片段说明了问题。

| 实验 | 观测到的结果 | 结论 |
| --- | --- | --- |
| 当前 Nano 输入 `### 本阶段交付`、`**M3.6 行内 diff**` | 两者和正文同为 `#CCCCCC`，修饰位为 0。表头修饰位为 1 | 当前 `markup.heading` 没有覆盖这个 H3，粗体语义也没有投影到该段 |
| 独立 48×18 的 `MarkdownRenderable` 只设带颜色和粗体的 `markup.heading` | 表头生效，H3 仍为正文 | 可用实际 span 检查作用域是否命中 |
| 独立加入 `markup.heading.3` 的粗斜体和颜色，同时分别试验 `markup.strong`、`markup.list` | H3 换色且修饰位为 5，强调可独立变色加粗，列表只改变标记 | 先为 1–6 级标题、强调、列表等明确映射，再看缺失的富文本能力 |
| 同一张两列短表，1 行表头、2 行数据 | 默认 7 行，`outerBorder: false` 为 5 行，仅关外框仍有内竖线。`borders: false` 或紧凑列模式可为 3 行 | 原有渲染器支持先做密度实验。若要求断开的横线，还需另行处理 |
| 深、浅和未知色模式对照 | 此样本表框 span 均出现 `#888888`。普通行内代码与链接共用强调蓝，后者加下划线并可能重复显示原 URL | 表框也需要传递主题。根据实际目标决定链接展示，别把所有代码都画成动作 |

以上只针对 [项目锁定的依赖](../../package.json) `@opentui/core 0.9.17`。可查 本地 `node_modules/@opentui/core/renderables/Markdown.d.ts` 的 `MarkdownOptions`、`MarkdownTableOptions` 与安装包 `index.node.js` 中的 `markup.heading`、`markup.list` 和 `borderColor`。测试渲染器报告的是提交给终端的样式，物理终端能否显示斜体、ANSI 色如何映射要再实看。以上替代样式只在内存中对照，未修改应用。

本次还复跑了 [terminal.test.ts](../../src/ui/terminal.test.ts) 和 [terminalTheme.test.ts](../../src/ui/terminalTheme.test.ts)。首次运行有一项工作树测试因 Node 无法在系统临时目录建夹具而报 `EPERM`。改用 SHA-256 一致的独立 Node 可执行文件后，原有 24 项全部通过。这些既有测试用于确认当前行为。上面的新样式对照和下面的候选指标没有计入这 24 项。

### 3. 按用户路径查差距

| 路径 | Nano 已支持 | 目前的摩擦与建议 |
| --- | --- | --- |
| [看工具执行](../../src/ui/terminalTranscript.ts#L548-L644) | 连续两项以上、已完成且明确只读才可合并，有独立详情 | 原始工具名、状态、目标容易同权，选中整行又同时变蓝、加粗、加下划线。首列保留动词与状态，路径或命令为主体，用时与辅助信息降级，原始 API 和参数留在详情 |
| [核对一次写入](../../src/ui/terminalTranscript.ts#L112-L216) | 前两项文件摘要、冲突、待核实、展开后双行号和真实证据 | 默认需先展开才能读代码。新增和删除整行染色，删除与失败共用错误色。成功的小补丁先露出改变的语句，冲突和不确定状态先占首行 |
| [移动工作树选中行](../../src/ui/terminalReview.ts#L1008-L1011) | 有差异、批注、复制路径及跳转 | 选中可覆盖原增删前景。让定位用独立标记或窄边，不遮掉变化方向。行内和工作树用一致的排版，仍注明两种来源 |
| [上滚等后台结果](../../src/ui/terminalTranscript.ts#L284-L338) | 已有跟随、可见记录锚、回底按钮、Ctrl+End 和展开定位 | 区分“停在历史”和“停在历史且有新内容”。回底提示、查找和复制共用一个稳定位置，用户选字时不抢点击 |
| [打开审阅与文件](../../src/ui/terminal.ts#L520-L540) | 审阅整页会替换会话。[审阅内部](../../src/ui/terminalReview.ts#L559-L574)可分列表与详情。[文件选择器](../../src/ui/terminalFilePicker.ts#L245-L283)可预览输入引用 | 两者都不能直接替代“从回答打开文件，保留会话”的阅读流程。M3.7 先让链接可达、可找、可返回，再扩展侧栏 |
| [切换项目、会话](../../src/ui/terminalPanels.ts#L381-L430) | 已有最近项目、标题筛选、分支和归档 | 先分清当前会话、键盘选中、需要操作三种状态。没有可靠的跨会话活动数据时不显示猜测的 Ready 或待办数 |
| [审批、交互终端与退出](../../src/ui/terminal.ts#L1249-L1292) | 审批默认拒绝，渲染后才能确认。Esc 先退局部，忙时双 Esc 可中断，还有 PTY 独立键盘路由 | 页脚从当前按键接收者生成。审批出现时撤掉与其冲突的工具、回底和输入提示。关掉审批后回原面板和原草稿 |

## 六、给下一次界面评审的样例

下面是设计建议，优先级仅用于这次界面讨论，正式阶段见[现有实施路线图](../nca-coding-agent-implementation-plan.md#m37--p2-文件预览与工作树审阅联动)。

### 80×23 的单轮任务

用同一个标题筛选问题贯穿输入、补丁、验证和审阅。以下是拟议的局部排版，`…` 表示此处省略了内容。示意中的操作沿用 Nano 现有快捷键。

```text
› 让标题筛选忽略大小写，保留同名项

• 已读取 2 个文件   picker.ts、picker.test.ts
• 已修改 src/picker.ts  +1 −1
    17 − return title.includes(query)
    17 + return title.toLowerCase().includes(query.toLowerCase())
         展开上下文 · Alt+Enter

• 定向测试 4/4 通过  ·  picker.test.ts
• 已保留同名标题。混合大小写、无命中和清空筛选也已覆盖。

  本轮结束 · 1 个文件 · 验收 1/1     /diff 改动   /review 验证

› 再看看空格输入

  工作区 · main                         Alt+↑/↓ 选步骤
```

如果只知道命令退出 0，就显示“退出 0”，不能填上“4/4”。若首文件成功、第二个冲突，标题换成“写入 1 个 · 冲突 1 个”，先露出冲突目标和原因，再显示已写文件预览。若外部编辑使证据过期，摘要立即改为“已过期 · /review 复验”。这样的视觉优先级与 M3.6 的证据语义一致。

### 顺序与验收

| 建议顺序 | 做到什么 | 评审时如何判定 |
| --- | --- | --- |
| **先做 · 正文和高度** | 分级标题、强调、列表、代码和链接独立样式，表格按内容收紧，普通结果摘要一行 | 用上面的同一合成样本，80×23 空稿跟随时对话至少 17 行，短表最多 5 行。43×14 下保留可辨认的返回入口、关键状态与输入位置 |
| **先做 · 步骤和差异** | 为已确认的小补丁直接显示变更行，限制总高度。冲突、失败、待核实不归入成功组 | 一次修改无需展开即可读到路径、方向和一个真实变更。多文件预览建议整组最多 6 个代码显示行，超出有数量和入口。选中后仍能认增删，重启后旧差异不变 |
| **与 M3.7 一起 · 阅读和焦点** | 共享页脚、回底、查找、复制反馈规则，文件和对话可切焦点 | 120×32 打开含中文和空格的路径，查表中词句，再缩到 80×23、43×14 并恢复。路径、查找、滚动锚、输入草稿和光标保留，后台结算不抢焦点 |
| **后续 · 项目与个性化** | 按需项目列表、可恢复的主题预览、身份色与未读分离 | 焦点切换不等于打开会话，重排后仍命中原 ID。切主题时同时看正文、补丁、审批，取消恢复，低色终端仍能区分各状态 |

### 复验不只看静态截图

1. **字符和样式分别断言**。在 [terminal.test.ts](../../src/ui/terminal.test.ts#L1603-L1616) 的既有夹具上保存字符帧，按可见文字匹配 `fg/bg/attributes`，不要只在源码里检索颜色名。检查中文、组合字符、emoji、长路径、右侧截断和换行续行。
2. **比较两帧之间的变化**。同一条消息依次流式、定稿、展开、重排、切焦、切主题。记录第一条可见消息的 ID 和内容偏移、当前选中步骤、按键接收者。没有用户动作时不得突然跳到底部。可参考 [Codex 跟随与选择测试](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tui/src/transcript_view/follow_control_tests.rs#L84-L327)。
3. **插入打断事件**。带草稿看历史，后台命令补上结果，文件加载中出现审批。按住 Enter 或连续 Esc 不得穿透到发送、批准或中断。关闭面板后的晚到响应不能重新打开面板。纯查看操作新增模型请求数和写入次数均为 0。
4. **换终端再判断**。Windows Terminal 深浅色、普通账户默认窗口、Linux 和 VS Code 集成终端分别复核。ConPTY 的变化字符流不能直接当作整屏图，必要时重建屏幕或与 OpenTUI 帧、会话事件交叉核实。窄屏和无色模式至少能靠文字判断“当前是谁、哪里改了、能否继续、怎样返回”。
5. **最后做真人比较**。同一任务并排对照现状与候选，分别记录找到首个失败、确认实际改动、回到原稿继续输入所需的按键数、误操作和用时。先记录基线再决定是否保留新增控件，本研究没有采集真人用时或偏好分数。

> 建议把“能否看见、能否辨认、能否回去”纳入每个功能的交付条件。第一步可以直接利用 OpenTUI 的样式映射和布局选项，在同一会话上验证标题、短表和补丁预览。
