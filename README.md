# Nano CLI Agent

Nano CLI Agent 是一个使用 OpenTUI 的全屏终端助手。它通过 OpenAI 兼容网关对话，也能读取和搜索文件、应用补丁、运行命令，以及在获得宿主授权后打开交互终端。

## 安装与启动

发布包包含 Node.js 和运行依赖。两种安装程序都支持离线安装，在已有安装上运行新版安装程序即可升级。运行中的会话可继续使用原版本。

| 平台 | 安装包 | 安装与启动 |
| --- | --- | --- |
| Linux x64 | `nano-cli-agent-<版本>-linux-x64.tar.gz` | 解压后以普通用户运行 `./install.sh`。在目标目录运行 `nca`，沿用当前终端。 |
| Windows x64 | `nano-cli-agent-<版本>-windows-x64.zip` | 完整解压后运行 `install.cmd`。重开终端，在目标目录运行 `nca`，打开独立的 Windows Terminal 窗口。 |

### Linux

Linux 基线 `5e51331` 的安装包已在 Debian 13 x64（glibc 2.41）验收。程序安装到 `~/.local/share/nano-cli-agent`，命令位于 `~/.local/bin/nca`。若当前终端找不到命令，运行 `export PATH="$HOME/.local/bin:$PATH"`。 [当前候选验收记录](docs/nca-coding-agent-implementation-plan.md#当前候选验收记录)

如果已经通过终端或云环境设置提供网关环境变量，可以直接运行 `nca`。也可以在解压目录执行以下命令，然后填写创建的配置文件。

```sh
config_dir="${XDG_CONFIG_HOME:-$HOME/.config}/nano-cli-agent"
mkdir -p "$config_dir"
if [ ! -f "$config_dir/.env" ]; then
  (umask 077; cp .env.example "$config_dir/.env")
fi
```

Linux 发布包只携带示例配置。运行时优先读取当前进程的环境变量，其次读取上述用户配置文件。完整本地执行要求系统安装非 setuid 的 `/usr/bin/bwrap` 0.12 或更新版本，并允许普通用户创建用户命名空间。隔离不可用时，聊天和只读文件工具仍可使用。

### Windows

安装目录为 `%USERPROFILE%\.nano-cli-agent\install`，安装程序会把 `nca` 加入用户 PATH。若此前通过安装包使用 `agi`，升级会将它替换为 `nca`。普通 `nca` 使用 Windows Terminal 的 `wt.exe` 应用执行别名打开独立窗口。要在当前终端运行 ZIP 安装版，使用 `nca --inline`。恢复会话可用 `nca --inline resume [id]`，退出码返回调用终端。

安装包携带构建时的 `.env`。启动时优先读取进程环境变量，再读取随当前版本安装的配置文件。含有有效密钥的 ZIP 应私下保存和传递。

## 配置网关

选择支持 Chat Completions 和工具调用的模型。源码入口默认从启动目录读取 `.env`，可以通过 `DOTENV_CONFIG_PATH` 指定其他文件。直接设置环境变量也可以启动。 [配置示例](.env.example)

| 环境变量 | 用途 |
| --- | --- |
| `OPENAI_BASE_URL` | OpenAI 兼容网关地址，保留 `/v1` 等前缀，也接受完整的 `/chat/completions` 地址。 |
| `OPENAI_API_KEY` | 模型网关的 Bearer 密钥。 |
| `DEEPSEEK_SEARCH_API_KEY` | DeepSeek Search API 的密钥，选填。留空时网页搜索不可用。 |
| `OPENAI_MODEL` | 网关识别的模型 ID。 |
| `OPENAI_REASONING_EFFORT` | 可选，默认 `medium`。支持 `none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`，实际可用值由模型和网关决定。 |
| `OPENAI_CONTEXT_WINDOW` | 可选，填写模型实际上下文窗口的 token 数，启用本地估算和滚动摘要。 |
| `LMNR_PROJECT_API_KEY` | 可选，开启 Laminar 交互追踪，也用于上传评估结果。 |

## 使用终端助手

全屏 TUI 将欢迎页、对话、面板和底部输入框对齐到同一内容区，配色跟随终端默认色板。命令发现和工具详情快捷键参考 GitHub Copilot CLI。[Copilot CLI 快捷键](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference) · [Codex CLI 上游来源与许可证](licenses/codex/README.md)

新会话的顶部显示带描边阴影和四角框的 NANO AGENT 字标。字标下方显示模型和推理档位、执行目录、Git 分支或分离 HEAD、写入权限、本地工具及网关凭据的配置状态。窄窗使用单行标题，长目录在中间缩略，可用 `/status` 查看完整路径。开始对话后，模型、权限和目录移到输入区下方。

| 操作 | 按键或命令 |
| --- | --- |
| 跳到对话的开头或末尾 | `/home` 回到开头，Ctrl+End 回到底部。 |
| 打开快捷键帮助或会话状态 | 空白输入区按 `?`，或输入 `/help`、`/status`。 |
| 查找命令 | 在空白输入区键入 `/`，用 ↑ / ↓ 选择、Enter 执行、Tab 补全。 |
| 新开或恢复会话 | `/new` 新开会话，`/resume` 用方向键选择会话并按 Enter 恢复，`/resume <id>` 直接恢复。 |
| 审阅改动和验证 | `/review` 打开审阅，Tab 切换轮次和工作树，方向键选中条目，Enter 查看详情。 |
| 引用文件 | 在输入处键入 `@`，输入路径关键词，Enter 预览，再按 Enter 插入引用。 |
| 发送消息或插入换行 | Enter 或 Shift+Enter。支持粘贴多行文本，忙碌时保留未发送的草稿。 |
| 浏览输入历史 | ↑ / ↓。返回最新位置可恢复未提交的草稿。 |
| 查看已执行的工具 | 空白输入区按 Ctrl+O 展开或收起当轮或最近一轮的工具详情。Alt+↑ / ↓ 选择单条记录，Alt+Enter 展开或收起。 |
| 操作已获准的 PTY | F6 切换对话与终端焦点，F7 切换 PTY 作业。PTY 获得焦点时，Ctrl+C 交给子终端。 |
| 收起当前面板或取消轮次 | Esc 先关闭面板或工具详情。运行时 500 毫秒内连按两次 Esc 中断，Ctrl+C 立即中断并保留草稿。审批时两者均取消当前请求。 |
| 退出 | 输入 `/exit` 直接退出。空闲时 Ctrl+C 先关闭面板或清空草稿，空白输入区无面板时在两秒内连按两次退出。 |

已发送的输入保存在启动目录的 `.nano-cli-agent-history.jsonl`，以便下次启动时使用方向键回翻。文件为明文，已由 Git 忽略。删除它即可清除跨会话的输入历史。当前会话的回复和工具结果可通过 `searchHistory` 和 `readHistoryItem` 回查。启用上下文窗口估算后，输入超过窗口的 80% 时会调用当前模型摘要较早的轮次。原记录仍可回查，摘要请求按网关的用量规则计费。

配置 `DEEPSEEK_SEARCH_API_KEY` 后，网页搜索会展示查询结果和来源。可用 `/status` 查看搜索是否已启用。搜索返回 HTTP 401 时，请检查搜索密钥。 [DeepSeek 搜索文档](https://api-docs.deepseek.com/zh-cn/guides/search/)

### 审阅与引用

`/review` 显示已确认的补丁、待核实事项和验证日志。工作树视图列出暂存、未暂存和未跟踪的改动，按 `G` 刷新。选中条目后可按 `P` 在 VS Code 打开项目，按 `O` 打开文件，或按 `C` 复制路径。选中已结算的原始命令，按 `R` 核对命令、目录、输入模式和权限范围，再按 Enter 确认重跑。重跑经过当前会话的权限流程，并留下独立记录。选中仍在运行的后台作业时，按 `S` 可以停止。

文件引用可直接编辑，例如 `@"src/ui/terminal.ts":L30-L60`。Git 目录从工作树根解析，普通目录从执行根解析。发送时会重新读取所选行段，并将摘录及来源发给模型。文件缺失、行号失效或内容超出预算时，输入框保留草稿以便修正。

每个交互轮次最多发起 30 次模型请求，包括历史摘要，并在活动时间达到 15 分钟时停止。宿主审批等待单独计时。达到上限后可发送新消息续接，已交回的后台作业仍可查看和停止。

### 恢复会话

`nca` 在当前执行目录打开欢迎页，发送第一条消息时才保存会话。`nca resume` 显示该目录最近活动的已开始会话，`nca resume <id>` 直接打开指定会话。源码入口使用 `pnpm start resume [id]`。保存后可从 `/status` 查看会话 ID。不同执行目录和 Git worktree 分开记录。

恢复后可查看原请求、已确认的操作、待核实事项和上次运行的验证证据。发送新消息后才会请求模型，旧工具调用会作为历史供核对。后台作业和宿主授权的有效期随原运行进程结束。另一个终端持有会话时，当前终端可以只读查看已保存的记录。

会话日志是本机明文，包含对话、发送的文件摘录和执行结果。Windows 保存在 `%USERPROFILE%\.nano-cli-agent\state`，Linux 保存在 `$XDG_STATE_HOME/nano-cli-agent`，未设置时使用 `~/.local/state/nano-cli-agent`。每个会话目录中的 `events.jsonl` 保存已记录的事件。新版可继续写入已有会话，旧版遇到新版事件时可只读查看可识别的记录前缀。日志尾行因意外退出被截断时，下一次获得写入权的进程会先备份尾行再修复。

## 工作区与宿主授权

启动时所在目录的真实路径是本次会话固定的工作区。默认的 `workspace` 权限适用于命令和补丁。完整本地执行提供 `listFiles`、`readFile`、`searchFiles`、`applyPatch`、`execCommand` 和 `runCode`，以及持续读取输出、发送输入和停止作业的工具。JavaScript 由 Nano 使用的 Node 执行，Python 需要可用的本机解释器。

每轮开始时，nca 读取当前 Git 工作树根目录的 `AGENTS.md`，并把该轮使用的规则发送给模型。普通目录使用执行根下的文件。规则更新从下一轮生效，`/status` 显示规则路径、执行目录、模型和写入范围。

| 平台 | 默认工作区权限 |
| --- | --- |
| Linux x64 | 命令使用 Bash。工作区与隔离的临时目录可写，区外普通文件按账户权限可读。区内嵌套挂载会阻止受限启动，联网和交互 PTY 需要宿主授权。 |
| Windows x64 | 命令优先使用 PowerShell 7，回退到 Windows PowerShell 5.1。首次受限写入会给当前用户拥有的 NTFS 工作区设置持续保留的 ACL 和 Low 完整性标签。读取和联网沿用宿主账户权限。 |

工作区需要位于 Nano 和 Node 的运行文件之外。已有的跨边界硬链接可能共享写入影响，结构化补丁会拒绝修改具有多个硬链接的文件。Linux 的受限工作区还须避开显式配置文件。 [Windows 执行边界及历史验收记录](https://github.com/georgehuan1994/nano-cli-agent/blob/5e5133120ecc853c94deb94e695f77c34abe01ac/docs/local-execution-implementation-plan.md)

在默认的 `workspace` 范围内，工作区外写入和交互终端等宿主操作需要审批。审批会展示操作、工作目录和请求理由，默认选中「拒绝」。用方向键选择「仅本次」或「本会话」并按 Enter 确认，按 Esc 取消本轮。「仅本次」授权当前操作，获准启动的宿主作业可以继续运行。「本会话」会把默认写入范围切换为 `host`，命令和补丁按当前系统账户的权限执行。也可以通过 `nca --write-scope host` 在启动时授权。`/permissions` 显示当前范围。`/permissions workspace` 恢复工作区限制，撤销本会话的宿主授权，并停止仍在运行的宿主作业，包括仅本次批准启动的作业。

## 从源码运行与构建

开发使用 pnpm 11.25.0，可用 Node.js 22.13 及以上的 22.x 版本或 Node.js 24 及以上启动 pnpm。安装依赖后，项目脚本使用锁文件指定的 Node 26。交互入口要求 Node.js 26.4.0 或更新的 26.x，必要时会自动用同一个 Node 启用 FFI 后重启。

```sh
pnpm install --frozen-lockfile
pnpm exec node --version
pnpm build
pnpm start
```

在仓库根目录根据 `.env.example` 准备 `.env`，或在终端直接设置网关变量。Linux 的原生构建需要 C 编译器及 Linux 开发头文件。Windows x64 使用系统自带的 .NET Framework 编译器。只重建本地执行监督器时，可在对应平台运行 `pnpm build:linux` 或 `pnpm build:windows`。

安装依赖后，在仓库根目录运行 `pnpm build:install`，即可从当前源码构建并为当前用户安装或更新 `nca`，省去手动打包和解压。Windows x64 需要仓库根目录的 `.env`，首次安装后需重开终端。Linux x64 需要 glibc 2.41 和 tar，请以普通用户运行，并确保 `~/.local/bin` 已加入 PATH。

源码默认以当前目录为工作区。从源码测试受限写入时，可先构建，再使用 Nano 仓库外的目录作为工作区，同时传入项目 Node、CLI 入口和配置文件的绝对路径。在 VS Code 中，F5 的「调试 Nano CLI Agent」适合调试界面。Windows x64 的「调试 Nano CLI Agent（本地执行）」会在检出目录外准备运行副本，支持在当前仓库测试受限写入并命中源码断点。 [VS Code 配置](.vscode/launch.json)

回环测试和真实模型测量见 [M0 自开发基线](docs/nca-m0-baseline.md)。阶段进度和后续工作见 [分阶段实施方案](docs/nca-coding-agent-implementation-plan.md)。

### 生成安装包与验收

在对应的 x64 平台执行 `pnpm install --frozen-lockfile` 和 `pnpm release`。Linux 发布环境要求 glibc 2.41 和 tar，Windows 发布前须准备仓库根目录的 `.env`。产物写入 `release/`。

运行 `pnpm test` 和 `pnpm check` 检查当前平台的测试、ESLint 和 TypeScript 类型。Windows x64 的 ConPTY 用例需要先用 `pnpm build` 生成原生启动器。安装验证按入口记录。

| 入口 | 验收方式 |
| --- | --- |
| Windows npm `.tgz` | 本地运行 `pnpm test:package:windows`，从干净安装验证真实 TUI 和本地执行。可加 `--require-standard-account` 要求使用普通账户。仓库中的 Windows 包端到端工作流目前停用。 |
| Windows ZIP | 用普通账户解压发布包、运行 `install.cmd`、重开终端，并用 `nca` 验证 Windows Terminal 启动和会话恢复。 |
| Linux `tar.gz` | 以普通用户运行 `pnpm test:package:linux`，覆盖干净安装、同一包重复安装、真实 TUI、会话恢复、审阅证据、权限、PTY 和进程回收。隔离后端不可用时可加 `--allow-unavailable` 验收降级路径。 |
| 从源码直接安装 | 运行 `pnpm build:install`，再通过用户 PATH 启动 `nca`，核对实际加载的版本和会话恢复。 |

验证旧版升级时，从已安装的旧版保存一条会话，再安装候选版，核对网关配置和会话恢复。记录旧版与候选版的版本或提交、所用安装入口、账户类型和结果。 [当前候选验收记录](docs/nca-coding-agent-implementation-plan.md#当前候选验收记录)

## 评估与追踪

```sh
pnpm eval
pnpm eval shell-tools
pnpm eval agent-multiturn
```

`shell-tools` 使用生产工具的参数声明，按模型选择的工具集合计算准确率。`agent-multiturn` 在独立的内存工作区中模拟文件操作和命令，按操作顺序、调用效率、禁用工具和模型裁判给回复的评分评估。历史用例中预填的 `runCommand` 记录仍可用于复现。 [单轮用例](evals/data/shell-tools.json) · [多轮用例](evals/data/agent-multiturn.json)

本地评估使用同一网关配置，在 `evals/reports/` 生成带 UTC+8 时间戳的 Markdown 报告。报告包含用例和评分，遇到请求失败时保留已经写入的进度和诊断。交互桌面环境会尝试打开报告，CI 环境可从输出中的路径查看。

设置 `LMNR_PROJECT_API_KEY` 可启用交互追踪。开发时也能用 `pnpm dlx lmnr-cli@0.5.10 setup` 授权并将密钥写入仓库的 `.env`。交互追踪包含模型与步骤统计、token 用量和会话标识，关闭对话正文、工具参数和结果的记录。

`pnpm eval:lmnr` 上传评估，可在末尾指定 `shell-tools` 或 `agent-multiturn`。评估上传包含用例、执行结果和评分，请使用允许上传的评估数据。比较历史记录时，使用 `taskId` 对照用例，并用 `selection-v3` 或 `multiturn-v5` 区分当前评分规则。

## 代码位置

| 路径 | 职责 |
| --- | --- |
| `src/cli.ts`、`src/ui/` | CLI 入口、交互界面和审批。 |
| `src/agent/` | 网关、会话历史、执行工具和平台后端。 |
| `native/`、`scripts/` | 原生监督器、打包、安装和发布验收。 |
| `src/eval/`、`evals/data/` | 评估逻辑和用例。 |

[开发规范](AGENTS.md) · [ESLint 规则与代码检查](docs/eslint-rules.md)
