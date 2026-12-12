# 开发指南

## 本地开发与调试

项目使用 pnpm 11.25.0。可用 Node.js 22.13 及以上的 22.x 版本或 Node.js 24 及以上启动 pnpm。`pnpm build`、`pnpm release` 和 `pnpm build:install` 沿用启动 pnpm 的 Node。安装依赖后，交互、测试和随包运行使用项目锁定的 Node 26。交互入口要求 Node.js 26.4.0 或更新的 26.x，必要时会用同一个 Node 启用 FFI 后重启。

源码和安装版共用用户目录中的 `settings.json`。根据示例配置测试网关或官方服务商，再启动交互或模型评估。 [配置示例](../.nca/settings.example.json) · [用户配置位置](usage.md#配置模型网关)

```sh
pnpm install --frozen-lockfile
pnpm exec node --version
pnpm build
pnpm start
```

Linux 的原生构建需要 C 编译器和 Linux 开发头文件。Windows x64 使用系统自带的 .NET Framework 编译器。只重建本地执行监督器时，在对应平台运行 `pnpm build:linux` 或 `pnpm build:windows`。

源码入口使用启动目录作为工作区。测试受限写入时，可先构建，再从仓库外的目录使用项目 Node 和 `dist/cli.js` 的绝对路径启动。

在 VS Code 中，F5 的「调试 Nano CLI Agent」适合调试界面。Windows x64 的「调试 Nano CLI Agent（本地执行）」会在检出目录外构建运行副本，支持在当前仓库测试受限写入并命中源码断点。 [VS Code 启动配置](../.vscode/launch.json)

## 测试与检查

使用 `pnpm test` 运行当前平台的测试，使用 `pnpm check` 检查 ESLint 和 TypeScript。Windows x64 的真实 ConPTY 用例需要先运行 `pnpm build` 生成原生启动器。修改 TypeScript 时，先运行受影响的单测，再用 `pnpm exec eslint <文件路径> --max-warnings 0` 检查。 [开发规范](../AGENTS.md) · [ESLint 规则与代码检查](eslint-rules.md)

复跑回环测试和真实模型对照题时，固定目标提交、运行版本、模型配置、任务提示和验收命令。 [M0 自开发基线](nca-m0-baseline.md) · [M2 实施记录](nca-coding-agent-implementation-plan.md#m2-实施记录)

## 构建、发布与验收

安装依赖后，在对应的 x64 平台运行 `pnpm release` 生成安装包，产物写入 `release/`。运行 `pnpm build:install` 可直接从当前源码为当前用户安装或升级 `nca`。

Windows 构建沿用启动 pnpm 的 Node 执行清理与编译，仓库内的 Node 硬链接即使带有 Low 完整性标签，也能正常构建。发布包仍包含项目锁定的 Node 26。

| 平台 | 构建和安装条件 |
| --- | --- |
| Windows x64 | 首次安装后重开终端，使用户 PATH 生效。 |
| Linux x64 | 发布环境需要 glibc 2.41 和 tar。用普通用户安装，确保 `~/.local/bin` 已加入 PATH。 |

两个平台的发布包均携带公开的 `.nca/settings.example.json`，构建无需网关凭据。安装程序仅在用户设置不存在时创建初始设置。已有 `settings.json` 必须符合 v2，校验通过后原样保留。 [用户配置位置](usage.md#配置模型网关)

| 入口 | 验收方式 |
| --- | --- |
| Windows npm `.tgz` | 运行 `pnpm test:package:windows`，验证干净安装、真实 TUI 和本地执行。可加 `--require-standard-account` 要求使用普通账户。仓库中的 Windows 包端到端工作流目前停用。 |
| Windows ZIP | 用普通账户解压发布包并运行 `install.cmd`。重开终端，用 `nca` 核对独立的 Windows Terminal 窗口，用 `nca resume` 验证会话恢复，用 `nca --inline` 核对当前终端行为。 |
| Linux `tar.gz` | 以普通用户运行 `pnpm test:package:linux`，覆盖干净安装、重复安装、真实 TUI、会话恢复、审阅证据、权限、PTY 和进程回收。隔离后端不可用时，可加 `--allow-unavailable` 验收降级路径。 |
| 从源码直接安装 | 运行 `pnpm build:install`，再通过用户 PATH 启动 `nca`，核对实际加载的版本和会话恢复。 |

验证安装或升级时，核对用户配置、当前程序、同格式会话恢复以及非当前格式的拒绝路径。后续重构遵循[数据格式与重构](../AGENTS.md#数据格式与重构)，同步更新读写方和测试夹具。记录旧版与候选版的版本或提交、安装入口、账户类型和结果。 [当前候选验收记录](nca-coding-agent-implementation-plan.md#当前候选验收记录)

## 评估与追踪

本地评估使用与交互入口相同的网关配置。可以通过 `NCA_PROFILE` 选择评估模型。`pnpm eval` 运行全部套件，也可以指定单个套件。

```sh
pnpm eval
pnpm eval shell-tools
pnpm eval agent-multiturn
```

`shell-tools` 复用生产工具的参数声明，按模型选中的工具集合评分。`agent-multiturn` 在独立的内存工作区模拟文件操作和命令，检查操作顺序、调用效率和禁用工具命中情况，并纳入模型裁判的回复评分。用例使用当前工具名称和输入结构，预填消息只接受当前工具。 [单轮用例](../evals/data/shell-tools.json) · [多轮用例](../evals/data/agent-multiturn.json)

Markdown 报告生成到 `evals/reports/`，文件名带 UTC+8 时间戳。遇到请求失败时，已写入的进度和诊断会保留。桌面环境会尝试打开报告，CI 可从命令输出查看路径。

通过用户设置中的 `laminar.apiKey` 启用交互追踪。可以填写 API Key，或使用 `${LMNR_PROJECT_API_KEY}` 引用启动环境中的密钥。交互追踪记录模型和步骤统计、token 用量及会话标识。对话正文、工具参数和结果的记录已关闭。

运行 `pnpm eval:lmnr` 上传全部评估，或在命令末尾指定 `shell-tools` 或 `agent-multiturn`。上传包含用例、执行结果和评分，请使用允许上传的评估数据。与历史结果比较时，用 `taskId` 对照用例，并按 `selection-v3` 或 `multiturn-v5` 核对评分规则。

## 代码位置

| 路径 | 职责 |
| --- | --- |
| [`src/cli.ts`](../src/cli.ts)、[`src/ui/`](../src/ui/) | CLI 入口、交互界面和审批 |
| [`src/agent/`](../src/agent/) | 网关、会话历史、执行工具和平台后端 |
| [`native/`](../native/)、[`scripts/`](../scripts/) | 原生监督器、打包、安装和发布验收 |
| [`src/eval/`](../src/eval/)、[`evals/data/`](../evals/data/) | 评估逻辑和用例 |

交互界面的命令发现和工具详情快捷键参考 GitHub Copilot CLI。Codex CLI 的上游来源和许可证见许可说明。 [Copilot CLI 快捷键](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference) · [Codex CLI 上游来源与许可证](../licenses/codex/README.md)
