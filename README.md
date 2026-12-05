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

## 单轮工具选择评估

这两套中文用例对应的单轮场景：
- [文件工具](evals/data/file-tools.json)
- [Shell 工具](evals/data/shell-tools.json)

使用支持工具调用的模型，复用上文的网关配置。从项目根目录运行：

```powershell
pnpm eval             # 运行两套评估
pnpm eval file-tools  # 只评估文件工具
pnpm eval shell-tools # 只评估 Shell 工具
```

每条用例只评估一次模型决策，不执行所选工具。黄金用例要求选中所有预期工具，次要用例按集合 F1 评分，负面用例要求避开禁用工具。`pnpm eval` 只在终端输出结果，即使配置了 Laminar 密钥也不会上报。

### 上报到 Laminar

配置上文的 OpenAI 网关变量和 `LMNR_PROJECT_API_KEY` 后，可以运行全部套件或指定一套：

```powershell
pnpm eval:lmnr             # 依次运行并上报两套评估
pnpm eval:lmnr file-tools  # 只评估文件工具
pnpm eval:lmnr shell-tools # 只评估 Shell 工具
```

模型调用和评分仍从当前机器或 CI 执行。Laminar 使用同一套用例和评分规则，运行后打印评估链接。在同一套件分组中可比较不同模型或版本的运行，并按用例 `taskId` 对照 `tool_selection_score`。用例得零分不会让命令失败，模型请求或上报错误会。

此模式会上报用例输入、目标、元数据、所选工具名、分数和评估追踪。模型调用 span 不记录请求和响应正文，但用例里的提示词仍会上报。只使用允许上传的数据，不要把密钥或真实用户对话放入用例。

两个评估脚本使用同一个 CLI 入口，分别等价于 `pnpm start eval` 和 `pnpm start eval --lmnr`，也可以在命令末尾加上套件名。

`pnpm test` 运行所有 `*.test.ts` 文件。评估回归测试使用模型和 SDK 替身，不调用网关或 Laminar。

## 目录结构

```text
.
├── docs/                        # 笔记与开发规范
├── evals/data/                  # 评估数据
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
│   │   ├── runLaminarSuite.ts   # 通过 Laminar SDK 运行并上报评估
│   │   ├── suite.ts             # 加载、校验、评分及本地运行
│   │   ├── system/
│   │   │   └── prompt.ts        # 复用 Agent 的系统提示词
│   │   └── tools/
│   │       ├── executor.ts      # 请求模型选择工具，不执行工具
│   │       └── registry.ts      # 评估专用工具注册表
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

| 开发依赖 | 用途 |
| --- | --- |
| `typescript` | 类型检查和编译。 |
| `tsx` | 直接运行 TypeScript 和监听源码变更，通过 `esbuild` 转译源码。 |
| `@types/node`、`@types/react` | Node.js 和 React 的类型声明。 |
| `eslint`、`@eslint/js` | ESLint 检查、自动修复及基础规则。 |
| `typescript-eslint` | TypeScript 解析器和严格的类型感知规则。 |
| `@stylistic/eslint-plugin` | 分号、引号、换行和尾逗号等风格规则。 |
| `eslint-plugin-simple-import-sort` | 自动排序导入和导出。 |
