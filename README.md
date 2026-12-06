# Nano CLI Agent

用 TypeScript 实现的终端对话程序。输入消息后，CLI 会实时显示模型的回复，并在当前会话中保留对话历史。

## 安装和运行

开发环境需要 Node.js 22.13 及以上的 22.x 版本，或 Node.js 24 及以上。本项目使用 pnpm 11.25.0，依赖版本由 `pnpm-lock.yaml` 锁定。

```powershell
pnpm install
# 首次配置时执行，然后按下文填写 .env
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
pnpm start
```

已有 `.env` 时直接运行 `pnpm start`。输入消息后按 Enter 发送，输入 `exit`、`quit` 或按 Ctrl+C 退出。

按 ↑ / ↓ 可回翻已发送的输入，回到最新位置时恢复未发送的草稿。相同的输入只保留一条，再次发送时会移到历史末尾；旧文件里的重复记录会在下一次发送时整理。输入历史以明文保存在启动目录的 `.nano-cli-agent-history.jsonl` 中，重启后仍可使用，Git 默认忽略该文件。删除此文件即可清除已保存的历史。

```powershell
pnpm dev          # 修改源码后自动重启
pnpm lint         # 检查 src 中的 TypeScript 和 TSX
pnpm lint:fix     # 自动修复 ESLint 可修复的问题
pnpm check        # 运行 ESLint 和 TypeScript 检查
pnpm build        # 编译到 dist/
node dist/cli.js  # 从项目根目录启动编译后的 CLI
```

代码规范见 [ESLint 规则与代码检查](docs/eslint-rules.md)。

## 配置 OpenAI 兼容网关

在项目根目录的 `.env` 中配置网关。已经设置的进程环境变量优先于 `.env`。

| 环境变量 | 用途 |
| --- | --- |
| `OPENAI_BASE_URL` | 网关地址，保留 `/v1` 等路径前缀。也可以直接填完整的 `/chat/completions` URL。 |
| `OPENAI_API_KEY` | 网关发放的 API Key，程序会通过 `Authorization: Bearer …` 发送。 |
| `OPENAI_MODEL` | 网关支持的模型 ID。 |
| `OPENAI_REASONING_EFFORT` | 可选，交互和评估共用的推理强度，默认 `medium`。可选 `none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`；实际支持值取决于模型和网关。 |
| `OPENAI_CONTEXT_WINDOW` | 可选，模型的上下文窗口大小，单位为 token。网关返回用量时，CLI 会一起显示。 |

请在 `OPENAI_API_KEY` 中填入网关发放的实际密钥，选择 `chat-completions` 的模型。

`.env` 已被 Git 忽略，`.env.example` 只存放示例值。

程序会统一处理网关地址并用 `/chat/completions` 发送流式请求。例如，`https://gateway.example.com/v1` 和 `https://gateway.example.com/v1/chat/completions` 对应同一个接口。 [AI SDK 5 OpenAI Provider](https://ai-sdk.dev/v5/providers/ai-sdk-providers/openai)

## Laminar 追踪

在项目根目录运行 `pnpm dlx lmnr-cli@0.5.10 setup`，在浏览器中授权并绑定项目。命令会将 `LMNR_PROJECT_API_KEY` 写入 `.env`。未配置这个变量时，CLI 仍可正常运行，不发送追踪。

启用追踪后，Laminar 会收到模型请求消息（包括对话历史）、模型响应以及工具调用数据，并记录模型、耗时和 token 用量。请勿在启用追踪的会话中输入不应上传的敏感内容。每轮对话生成一条 trace，同一次 CLI 运行中的各轮共享一个 session ID。正常退出时，CLI 会发送尚未上报的追踪数据。

运行 `pnpm start`，完成两轮测试对话后输入 `exit`。回到项目根目录的终端查询最近两条追踪，确认它们的 `session_id` 相同：

```powershell
pnpm dlx lmnr-cli@0.5.10 sql query "SELECT id, start_time, session_id FROM traces ORDER BY start_time DESC LIMIT 2" --json
```

## 运行评估

评估复用上文的网关配置。所有套件都需要模型支持工具调用，`agent-multiturn` 还需要模型支持结构化 JSON 输出。从项目根目录运行以下命令。

```powershell
pnpm eval                 # 依次运行全部三套评估
pnpm eval file-tools      # 单轮文件工具选择
pnpm eval shell-tools     # 单轮 Shell 工具选择
pnpm eval agent-multiturn # 多轮任务执行与回复质量
```

本地评估每套显示一条进度条，包含百分比、预计剩余时间和已完成用例数。进度写入 `stderr`，交互终端原地刷新，重定向或 CI 环境每套仅输出最终状态行。最后一行给出报告路径。

在本机桌面运行时，所选套件全部完成后，CLI 会用系统默认的 Markdown 应用打开本次报告。CI 和没有图形会话的 Linux 环境可通过最后一行的路径查看报告。

每次命令在 [evals/reports/](evals/reports/) 生成一份独立的 Markdown 报告。文件名包含 UTC 开始时间和套件名，运行全部套件时使用 `all`。例如 `2026-12-06T08-30-00.123Z-all.md` 包含两套单轮和一套多轮的全部 21 条用例。报告会随执行逐步写入，保留在本机，由 Git 忽略。模型或裁判请求失败时，报告记录失败的用例、阶段和原因，并保留此前已写入的内容。

单轮套件的明细表列出用户请求、预期或禁用工具、实际选择和得分。黄金用例要求选中所有预期工具，次要用例按集合 F1 评分，负面用例要求避开禁用工具。[文件工具用例](evals/data/file-tools.json) · [Shell 工具用例](evals/data/shell-tools.json)

### 多轮 Agent 评估

`agent-multiturn` 包含三条用例。第一条要求读取 `package.json` 并回答项目名。第二条接续已有的 Node.js 对话，要求先列出 `src` 下的文件，再读取入口文件。第三条检查列目录时是否避开了 `shell`。每条用例从独立的 `prompt` 或预填的 `messages` 开始，循环在模型给出回复或达到该用例的 `maxSteps` 时结束。[本地数据集](evals/data/agent-multiturn.json) · [上游参考数据](https://github.com/Hendrixer/agents-v2/blob/done/evals/data/agent-multiturn.json)

每条用例自带一个内存中的模拟项目。`listFiles` 列出指定目录的直接子项，`readFile` 返回指定文件的内容。例如在第二条用例中，列出 `.` 可以找到 `src/`，入口文件的路径是 `src/index.ts`。读取不存在的路径或把目录当文件读取时，下一步模型请求会收到工具错误，Agent 可以据此修正路径。

数据集的 `workspace` 用对象表示目录、用字符串表示文件内容。`target.referencePaths` 指定裁判参考的路径，加载用例时会从同一个模拟项目生成参考结果。模拟 `shell` 支持 `ls [目录]` 和 `cat 文件`，也在该项目内查询。

| 指标 | 评分方式 |
| --- | --- |
| `toolOrder` | 从头依次匹配预期调用顺序，得分为已匹配项占预期项的比例。预期调用之间可以穿插其他工具。 |
| `toolsAvoided` | 整段对话避开所有禁用工具得 1 分，命中任一禁用工具得 0 分。 |
| `outputQuality` | 每条用例额外调用一次当前配置的模型作为 LLM judge。裁判看到 Agent 的起始对话、每步实际调用的参数和工具返回的内容或错误，并结合用例参考结果为最终回复打 1 到 10 分，再除以 10。 |

每条用例先显示预期顺序、实际调用和禁用工具检查结果。比如 `listFiles ×2 → readFile ×4` 表示连续列了两次目录，再连续读了四次文件。如果预期是 `listFiles → readFile`，按序匹配就是 `2/2`。

Agent 执行结束后，报告先写入完整的「最终回复」和可折叠的「对话与工具记录」。展开记录可查看起始对话的角色、各步骤的工具参数，以及按 `toolCallId` 对应的返回内容或错误。裁判返回后追加完整评语，标题中标出十分制评分。回复和评语保留 Markdown 的段落、表格、列表和代码围栏。

汇总中的顺序匹配率是各条用例匹配率的平均值。禁用工具一项单列有此限制的用例，例如 `1/2 条受限用例违规` 表示有两条用例设了禁用工具，其中一条调用了禁用工具。

### 上报到 Laminar

配置上文的 OpenAI 网关变量和 `LMNR_PROJECT_API_KEY` 后，使用 `eval:lmnr` 上报结果。

```powershell
pnpm eval:lmnr                 # 依次运行并上报全部三套
pnpm eval:lmnr agent-multiturn # 只上报多轮评估，也可指定 file-tools 或 shell-tools
```

模型调用和评分仍从当前机器或 CI 执行。Laminar 使用与本地相同的用例和评分规则，运行后打印评估链接。在同一套件分组中可按 `taskId` 对照不同模型或版本的结果。单轮套件上报 `tool_selection_score`，多轮套件分别上报上表三项指标。零分作为正常评估结果记录。模型请求、裁判响应解析或上报出错时，命令会报告失败。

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
│   │   ├── context/             # 上下文窗口配置
│   │   ├── system/              # 系统提示词
│   │   └── tools/
│   │       └── registry.ts      # Agent 工具注册表
│   ├── eval/
│   │   ├── dataset.ts           # 套件名称、默认顺序和 JSON 读取
│   │   ├── runLocalSuite.ts     # 编排一次本地评估运行
│   │   ├── localReport.ts       # 创建报告、生成导航及套件汇总
│   │   ├── progress.ts          # 输出各套件进度
│   │   ├── runLaminarSuite.ts   # 通过 Laminar SDK 运行并上报评估
│   │   ├── single/              # 文件和 Shell 工具选择共用单轮评估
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
│   │       ├── scoring.ts       # 工具顺序、禁用工具和回复质量评分
│   │       └── scoring.test.ts  # 多轮评分单测
│   └── ui/
│       ├── App.tsx              # 管理对话历史与界面状态
│       └── components/          # 输入、消息、等待状态和用量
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
| `ink`、`react` | 用 React 组件渲染和管理终端交互。 |
| `ink-spinner` | 显示等待模型回复的动画。 |
| `open` | 通过系统默认应用打开本地评估报告。 |

| 开发依赖 | 用途 |
| --- | --- |
| `typescript` | 类型检查和编译。 |
| `tsx` | 直接运行 TypeScript 和监听源码变更，通过 `esbuild` 转译源码。 |
| `@types/node`、`@types/react` | Node.js 和 React 的类型声明。 |
| `eslint`、`@eslint/js` | ESLint 检查、自动修复及基础规则。 |
| `typescript-eslint` | TypeScript 解析器和严格的类型感知规则。 |
| `@stylistic/eslint-plugin` | 分号、引号、换行和尾逗号等风格规则。 |
| `eslint-plugin-simple-import-sort` | 自动排序导入和导出。 |
