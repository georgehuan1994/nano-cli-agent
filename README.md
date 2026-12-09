# Nano CLI Agent

用 TypeScript 和 OpenTUI 实现的全屏终端对话程序。CLI 实时显示模型回复、工具结果和本地作业，并在退出时恢复外层终端。

## 安装和运行

本项目使用 pnpm 11.25.0，可用现有的 Node.js 22.13 及以上的 22.x 版本或 Node.js 24 及以上启动 pnpm。`pnpm install` 会为本项目安装 Node.js 26.4.0 及以上的 26.x 版本，具体版本和依赖由 `pnpm-lock.yaml` 锁定。项目脚本和 `pnpm exec` 使用这个运行时。

交互入口要求 Node.js 26.4.0 或更新的 26.x 版本。当前 Node 需要开启 FFI 时，入口会沿用同一个 Node 和当前终端重启一次。`--help` 和 `eval` 可以直接运行，无需初始化 OpenTUI。

```powershell
pnpm install
pnpm exec node --version # 查看项目使用的 Node.js 版本
# 首次配置时执行，然后按下文填写 .env
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
pnpm start
```

交互入口以启动目录的真实路径作为本次会话固定的工作区。Windows x64 提供 PowerShell 命令、JavaScript 和已安装的 Python，以及文件读取、搜索和补丁工具。默认写入范围为 `workspace`，首次受限写入会为当前用户拥有的 NTFS 工作区设置常驻 ACL 和 Low 完整性标签。子进程退出后，工作区授予会保留。文件读取和联网继续受宿主账户原有权限控制。 [本地执行实施计划](docs/local-execution-implementation-plan.md)

工作区执行要求 Nano 安装目录和项目 Node 位于工作区之外。要在另一个项目中运行，先在 Nano 仓库构建并保存入口，然后切换目录。Windows x64 的 `pnpm build` 会使用系统自带的 .NET Framework 编译器构建宿主启动器。

```powershell
pnpm build
$nanoNode = pnpm exec node -p process.execPath
$nanoCli = (Resolve-Path dist/cli.js).Path
# 如需继续使用 Nano 仓库中的 .env，可在切换目录前指定它
if (Test-Path .env) { $env:DOTENV_CONFIG_PATH = (Resolve-Path .env).Path }
Set-Location C:\path\to\workspace
& $nanoNode $nanoCli
```

需要以当前 Windows 账户权限执行时，模型可以请求宿主审批。界面展示完整操作、实际目录和理由，默认选中「拒绝」。用方向键选择「仅本次」或「本会话」再按 Enter 确认，按 Esc 可以取消本轮。也可以在启动时显式选择 `--write-scope host`。输入 `/permissions workspace` 可收回宿主权限并停止该会话的宿主作业。 [执行边界和验收记录](docs/local-execution-implementation-plan.md#阶段-3--权限流程与-opentui)

已有 `.env` 时直接运行 `pnpm start`。输入消息后按 Enter 发送，按 Shift+Enter 插入换行，也可以直接粘贴多行文字。运行中按 Esc 取消本轮，输入 `exit`、`quit` 或按 Ctrl+C 退出。可使用滚轮滚动会话，用 Alt+↑ / ↓ 选择工具记录，按 Alt+Enter 展开或折叠。

Windows x64 的源码入口和安装包入口都支持经宿主授权的 PTY。从源码测试前，首次运行 `pnpm build:windows` 构建宿主启动器。用 F6 在编辑器和终端之间切换焦点，用 F7 在多个 PTY 作业之间切换。

按 ↑ / ↓ 可回翻已发送的输入，回到最新位置时恢复未发送的草稿。相同的输入只保留一条，再次发送时会移到历史末尾；旧文件里的重复记录会在下一次发送时整理。输入历史以明文保存在启动目录的 `.nano-cli-agent-history.jsonl` 中，重启后仍可使用，Git 默认忽略该文件。删除此文件即可清除已保存的历史。

```powershell
pnpm dev          # 修改源码后自动重启
pnpm lint         # 检查 src 中的 TypeScript
pnpm lint:fix     # 自动修复 ESLint 可修复的问题
pnpm check        # 运行 ESLint 和 TypeScript 检查
pnpm build        # 编译到 dist/
pnpm exec node dist/cli.js # 从项目根目录启动编译后的 CLI
```

代码规范见 [ESLint 规则与代码检查](docs/eslint-rules.md)。

### Windows 一键安装

配置仓库根目录的 `.env` 后，运行 `pnpm release`。`release/` 下会生成 `nano-cli-agent-<版本>-windows-x64.zip`，其中包含 `.env`、程序、运行依赖和项目锁定的 Node 26。

解压后双击 `install.cmd`。安装按当前用户写入 `%USERPROFILE%\.nano-cli-agent\install`，并把 `nca` 加入用户 PATH。再次运行新版的 `install.cmd` 会切换到新版程序和包内的 `.env`，正在运行的会话可以继续使用原来的版本。覆盖安装时，旧版随包安装的 `agi` 入口会自动替换。安装可以离线完成，使用包内的专用 Node 26。

重新打开一个终端，在目标目录输入 `nca` 即可打开独立的 Windows Terminal 窗口。Nano 会以调用 `nca` 时的目录作为工作区。此启动入口使用 Windows Terminal 的 `wt.exe`，默认 `workspace` 权限的写入条件见上文。

### VS Code 调试

执行 `pnpm install` 后，按 F5 启动「调试 Nano CLI Agent」。它使用项目的 Node 26，以 Nano 仓库为工作区，目录浏览、读取和搜索可直接使用。仓库包含 Nano 自身的运行文件，受限命令和写入在此工作区不可用。

在 Windows x64 上开发本地执行功能时，选择「调试 Nano CLI Agent（本地执行）」并按 F5。用 PATH 上现有的 Node 进入启动脚本后，脚本使用仓库外的 pnpm Node 26 构建和运行调试副本，以仓库根为实际工作区并读取该仓库的 `.env`。可在仓库的 TypeScript 源码设置断点。停止后再次按 F5 会构建当前源码。首次在该目录执行受限命令或写入时，ACL 和 Low 完整性标签应用到实际工作区。 [VS Code 调试配置](.vscode/launch.json)

本机 AclSandbox 下已验证 `node --test --test-isolation=none` 可运行定向测试。Node 默认测试模式创建子进程时可能返回 `EPERM`。全量 `pnpm test` 可在普通调试终端执行，或通过 Nano 的宿主审批执行。

Windows x64 发布验收可运行 `pnpm test:package:windows`。它构建、打包并在干净目录安装当前产物，从实际安装的命令进入真实 TUI。普通账户上加 `--require-standard-account`，用于核对发布所需的普通账户路径。 [阶段 4 端到端验收](docs/local-execution-implementation-plan.md#端到端验收e2e)

## 配置 OpenAI 兼容网关

在项目根目录的 `.env` 中配置网关。已经设置的进程环境变量优先于 `.env`。

| 环境变量 | 用途 |
| --- | --- |
| `OPENAI_BASE_URL` | 网关地址，保留 `/v1` 等路径前缀。也可以直接填完整的 `/chat/completions` URL。 |
| `OPENAI_API_KEY` | 模型网关与 DeepSeek 网页搜索共用的 Bearer 密钥。运行搜索时，CLI 会将此密钥直接发送到 `api.deepseek.com`。 |
| `OPENAI_MODEL` | 网关支持的模型 ID。 |
| `OPENAI_REASONING_EFFORT` | 可选，交互和评估共用的推理强度，默认 `medium`。可选 `none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`；实际支持值取决于模型和网关。 |
| `OPENAI_CONTEXT_WINDOW` | 可选，填入所用模型的实际上下文窗口大小（token），启用本地输入估算与自动摘要。留空时仍可使用会话历史和回查工具。 |

请选择支持 Chat Completions 和工具调用的模型。

`.env` 已被 Git 忽略，`.env.example` 只存放示例值。

程序会统一处理网关地址并用 `/chat/completions` 发送流式请求。例如，`https://gateway.example.com/v1` 和 `https://gateway.example.com/v1/chat/completions` 对应同一个接口。 [AI SDK 5 OpenAI Provider](https://ai-sdk.dev/v5/providers/ai-sdk-providers/openai)

## 网页搜索

在交互式 CLI 中输入“请联网查一下 Node.js 最新 LTS 版本，并给出官方链接”。模型调用 `webSearch({ query })` 时，CLI 向 DeepSeek 独立 Search API 发送查询，取前 5 条结果的标题、链接和摘要。模型根据这些结果回答并引用来源，终端会显示搜索的参数、结果或错误。

搜索和模型调用使用同一个 `OPENAI_API_KEY`，因此该密钥需要同时被模型网关和 DeepSeek 接受。如果搜索返回 HTTP 401，请检查当前密钥能否访问 DeepSeek 官方 API。搜索请求的超时时间为 10 秒。[DeepSeek Search API 文档](https://api-docs.deepseek.com/zh-cn/guides/search/)

## 会话历史与上下文窗口

同一次 CLI 运行中，Agent 按顺序保存用户输入、助手答复、工具调用及其结果或错误。搜索后可以直接问“刚才第二条结果的 URL 是什么？”，即使上一条答复只提到第一条，也可以核对当时返回的记录。要求查看最新结果时，再次发起搜索。

当原文已移出模型窗口，Agent 可以用 `searchHistory` 按关键词、角色或工具名定位记录，再用 `readHistoryItem` 按 ID 和字符偏移读取。每条工具输出最多保存 1 MiB，超出时记录截断状态。一次默认读取 4,000 个 Unicode 码点，预算较紧时缩短，可连续翻页。完整会话档案位于内存中，随 CLI 退出释放；磁盘上的输入历史仅供方向键回翻。

配置 `OPENAI_CONTEXT_WINDOW` 后，每次请求前都在本地估算系统提示、工具声明和实际消息的 token 数。输入超过窗口的 80% 时，Agent 优先压缩较早的完整轮次，目标是让压缩后的输入降到窗口的 25% 或以下，并尽量保留近期原文。25% 不是硬上限：系统消息、本轮问题和完整工具交互可能让实际占用更高。摘要由当前网关和模型生成，会产生额外的请求、延迟和 token 用量。压缩更新发送给模型的内容，会话档案仍可回查。未知模型使用 `o200k_base` 近似估算，终端用量取自网关实际报告。

## Laminar 追踪

在项目根目录运行 `pnpm dlx lmnr-cli@0.5.10 setup`，在浏览器中授权并绑定项目。命令会将 `LMNR_PROJECT_API_KEY` 写入 `.env`。未配置这个变量时，CLI 仍可正常运行，不发送追踪。

启用交互追踪后，Laminar 记录轮次、模型步骤耗时、模型名称和 token 用量。对话原文、模型响应、工具参数和输出、审批内容及异常原文不参与交互追踪。模型网关仍接收回复所需的上下文。每轮对话生成一条 trace，同一次 CLI 运行中的各轮共享一个 session ID，正常退出时会刷新追踪。

运行 `pnpm start`，完成两轮测试对话后输入 `exit`。回到项目根目录的终端查询最近两条追踪，确认它们的 `session_id` 相同：

```powershell
pnpm dlx lmnr-cli@0.5.10 sql query "SELECT id, start_time, session_id FROM traces ORDER BY start_time DESC LIMIT 2" --json
```

## 运行评估

两套评估面向计划中的 `runCommand({ command })` 接口。交互式 CLI 提供时间、网页搜索和会话回查工具。评估复用上文的网关配置，要求模型支持工具调用，多轮评估还需要模型支持结构化 JSON 输出。

```powershell
pnpm eval                 # 依次运行两套评估
pnpm eval shell-tools     # 单轮判断何时使用本地工具
pnpm eval agent-multiturn # 多轮任务执行与回复质量
```

本地评估每套显示一条进度条，包含百分比、预计剩余时间和已完成用例数。进度写入 `stderr`，交互终端原地刷新，重定向或 CI 环境每套仅输出最终状态行。最后一行给出报告路径。

在本机桌面运行时，所选套件全部完成后，CLI 会用系统默认的 Markdown 应用打开本次报告。CI 和没有图形会话的 Linux 环境可通过最后一行的路径查看报告。

每次运行生成一份 Markdown 报告，文件名和报告头都使用 UTC+8 开始时间。文件名包含毫秒、时区偏移和套件名，例如 `2027-01-01T00-05-06.123+0800-shell-tools.md`。运行全部套件时，套件名为 `all`。报告随执行逐步写入，保留在本机，由 Git 忽略。模型或裁判请求失败时，报告记录失败的用例、阶段和原因，并保留此前已写入的内容。[报告目录](evals/reports/)

`shell-tools` 覆盖目录列表、文件读取、搜索、补丁、项目命令和直接问答。例如，“帮我运行测试”应调用 `execCommand`，“告诉我怎么运行测试”应直接回答。单轮使用本地工具的生产参数声明来记录选择。模型选中的工具集合完全符合用例目标时得 1 分，报告以得分的题数占比显示**工具选择正确率**。 [单轮用例](evals/data/shell-tools.json)

### 多轮 Agent 评估

`agent-multiturn` 覆盖读取 `package.json`、接续旧对话探索源码、依据用户提供的目录树直接回答，以及搜索代码、应用补丁并运行测试。每条用例从独立的 `prompt` 或预填的 `messages` 开始，循环在模型给出回复或达到该用例的 `maxSteps` 时结束。历史对话里的 `runCommand` 消息和调用编号会原样提供给模型。 [多轮用例](evals/data/agent-multiturn.json) · [上游参考数据](https://github.com/Hendrixer/agents-v2/blob/done/evals/data/agent-multiturn.json)

每条用例通过同一个执行会话访问独立的内存工作区。文件工具和模拟测试命令共享文件状态，成功后记录操作类型和解析后的路径。例如，`listFiles` 传入 `./src` 或 `src` 都记为 `list(src)`。命令失败时，模型可以根据返回结果重试。数据集中的 `target.expectedOperations` 指定要依次完成的操作，加载时从同一工作区读取裁判参考内容。

| 指标 | 评分方式 |
| --- | --- |
| `operationOrder` | 按顺序匹配成功操作的类型和路径，得分为已匹配项占预期项的比例。允许在中间探索其他路径或重试。预期操作为空时该项得 1 分。 |
| `toolCallEfficiency` | 按序命中的预期操作数除以实际工具调用总数。同一步发出的多次调用逐次计入，失败和重复尝试也计入总数。零调用时，无预期操作得 1 分，有预期操作得 0 分。 |
| `toolsAvoided` | 整段对话避开所有禁用工具得 1 分，命中任一禁用工具得 0 分。 |
| `outputQuality` | 每条用例额外调用一次当前配置的模型作为 LLM judge。裁判看到 Agent 的起始对话、每步实际调用的参数和工具返回的内容或错误，并结合用例参考结果为最终回复打 1 到 10 分，再除以 10。 |

每条用例分别显示操作顺序、工具调用效率、调用总数、命中数和失败数。例如，查入口时共调用 7 次，其中有 2 次依次命中 `list(src)` 和 `read(src/index.ts)`，则操作顺序为 `2/2`，工具调用效率为 `2/7`（28.6%）。如果仅用一次调用完成第一步就结束，操作顺序为 `1/2`，效率为 `1/1`（100%）。

Agent 执行结束后，报告先写入完整的「最终回复」和可折叠的「对话与工具记录」。展开记录可查看起始对话的角色、各步骤的工具参数，以及按 `toolCallId` 对应的返回内容或错误。裁判返回后追加完整评语，标题中标出十分制评分。回复和评语保留 Markdown 的段落、表格、列表和代码围栏。

汇总中的操作顺序匹配率和工具调用效率分别取各条用例得分的算术平均值。禁用工具一项单独统计设有限制的用例，命令执行失败的调用也计入违规检查。

### 上报到 Laminar

配置上文的 OpenAI 网关变量和 `LMNR_PROJECT_API_KEY` 后，使用 `eval:lmnr` 上报结果。

```powershell
pnpm eval:lmnr                 # 依次运行并上报两套评估
pnpm eval:lmnr agent-multiturn # 只上报多轮评估，也可指定 shell-tools
```

模型调用和评分仍从当前机器或 CI 执行。Laminar 使用与本地相同的用例和评分规则，运行后打印评估链接。单轮上报 `tool_selection_accuracy`，多轮上报上表四项指标。比较历史结果时，可按 `taskId` 对照用例，并用 `scoringVersion` 识别本次的 `selection-v3` 和 `multiturn-v5` 评分规则。零分作为正常评估结果记录。模型请求、裁判响应解析或上报出错时，命令会报告失败。

此模式会上报用例输入、目标、元数据、执行结果、分数和评估追踪。多轮执行结果包含各步工具调用、参数、模拟返回值和模型回复。模型调用 span 关闭了请求和响应正文记录。请使用允许上传的用例数据。

两个评估脚本使用同一个 CLI 入口，分别等价于 `pnpm start eval` 和 `pnpm start eval --lmnr`，也可以在命令末尾加上套件名。

`pnpm test` 运行所有 `*.test.ts` 文件。评估回归测试使用模型和 SDK 替身，不调用网关或 Laminar。

## 目录结构

```text
.
├── docs/                        # 笔记与开发规范
├── evals/data/                  # 评估数据
├── evals/reports/               # 每次本地运行生成的 Markdown 报告
├── src/
│   ├── cli.ts                   # 统一入口，启动终端 UI 或运行评估
│   ├── types.ts                 # 网关配置与 token 用量类型
│   ├── agent/
│   │   ├── config.ts            # 读取和校验网关配置
│   │   ├── runAgent.ts          # 向模型发送消息并读取流式响应
│   │   ├── context/             # 会话档案、窗口估算与滚动摘要
│   │   ├── system/              # 系统提示词
│   │   └── tools/
│   │       ├── history.ts       # 搜索会话记录并分页读取原文
│   │       ├── registry.ts      # Agent 工具注册表
│   │       └── webSearch.ts     # DeepSeek 网页搜索工具
│   ├── eval/
│   │   ├── dataset.ts           # 套件名称、默认顺序和 JSON 读取
│   │   ├── runLocalSuite.ts     # 编排一次本地评估运行
│   │   ├── localReport.ts       # 创建报告、生成导航及套件汇总
│   │   ├── progress.ts          # 输出各套件进度
│   │   ├── runLaminarSuite.ts   # 通过 Laminar SDK 运行并上报评估
│   │   ├── single/              # 单轮 Shell 工具选择评估
│   │   │   ├── cases.ts         # 加载和校验单轮用例
│   │   │   ├── tools.ts         # 候选工具定义
│   │   │   ├── executor.ts      # 记录模型一次决策选中的工具
│   │   │   ├── runLocal.ts      # 逐题记录工具选择和得分
│   │   │   └── scoring.ts       # 按用例类别为工具选择评分
│   │   └── multi/
│   │       ├── cases.ts         # 加载和校验多轮用例
│   │       ├── executor.ts      # 接续对话，执行模拟工具并记录步骤
│   │       ├── workspace.ts     # 按路径读取用例中的模拟文件和目录
│   │       ├── runLocal.ts      # 逐条运行多轮评估并累计分数
│   │       ├── report.ts        # 排版工具检查、回复、评语和汇总
│   │       ├── scoring.ts       # 工作区操作顺序、工具调用效率、禁用工具和回复质量评分
│   │       └── scoring.test.ts  # 多轮评分单测
│   └── ui/
│       ├── approvals.ts         # 宿主审批状态和展示内容
│       ├── controller.ts        # 会话、模型流、工具和本地控制
│       └── terminal.ts          # OpenTUI 渲染与键盘输入
├── .env.example
├── eslint.config.mjs
├── package.json
├── pnpm-lock.yaml
├── pnpm-workspace.yaml
├── tsconfig.json
└── tsconfig.build.json
```

## 依赖包

| 运行依赖 | 用途 |
| --- | --- |
| `ai` | Vercel AI SDK 5，负责流式生成、对话消息类型和用量数据。 |
| `@ai-sdk/openai` | OpenAI Provider，连接自定义网关的 Chat Completions 接口。 |
| `@lmnr-ai/lmnr` | 将可选的模型和工具调用追踪发送到 Laminar。 |
| `zod` | AI SDK 要求的 schema 校验对等依赖。 |
| `dotenv` | 从当前目录的 `.env` 加载配置。 |
| `@opentui/core` | 渲染全屏终端界面、编辑区和嵌入终端。 |
| `open` | 通过系统默认应用打开本地评估报告。 |

| 开发依赖 | 用途 |
| --- | --- |
| `typescript` | 类型检查和编译。 |
| `tsx` | 直接运行 TypeScript 和监听源码变更，通过 `esbuild` 转译源码。 |
| `@types/node` | Node.js 的类型声明。 |
| `eslint`、`@eslint/js` | ESLint 检查、自动修复及基础规则。 |
| `typescript-eslint` | TypeScript 解析器和严格的类型感知规则。 |
| `@stylistic/eslint-plugin` | 分号、引号、换行和尾逗号等风格规则。 |
| `eslint-plugin-simple-import-sort` | 自动排序导入和导出。 |
