# Nano CLI Agent

Nano CLI Agent（`nca`）是一个全屏终端助手。它通过 OpenAI 兼容网关与你对话，可以读取项目文件、应用补丁、运行命令，并保留会话与验证记录供审阅和续接。

<a href="screenshots/nca-default-window.png"><img src="screenshots/nca-default-window.png" width="640" alt="Nano CLI Agent 的 Windows 默认独立窗口（80 列 × 23 行）"></a>

[使用指南](docs/usage.md) · [开发指南](docs/development.md) · [实施路线图](docs/nca-coding-agent-implementation-plan.md)

## 快速上手

### 安装

| 平台 | 安装方式 |
| --- | --- |
| Windows x64 | 完整解压 ZIP，在解压目录运行 `.\install.cmd`，然后重开终端。 |
| Linux x64 | 解压 `tar.gz`，在解压目录以普通用户运行 `./install.sh`。如果终端找不到 `nca`，运行 `export PATH="$HOME/.local/bin:$PATH"`。 |

### 配置并启动

选择支持 Chat Completions 和工具调用的模型，并准备三个网关变量。

| 变量 | 填写内容 |
| --- | --- |
| `OPENAI_BASE_URL` | OpenAI 兼容网关地址，例如 `https://gateway.example.com/v1` |
| `OPENAI_API_KEY` | 网关发放的 API Key |
| `OPENAI_MODEL` | 网关识别的模型 ID |

可以在启动终端设置这些环境变量。使用配置文件时，Windows ZIP 可读取随包 `.env`，Linux 默认读取 `~/.config/nano-cli-agent/.env`，源码入口默认读取启动目录的 `.env`。[配置示例](.env.example) · [各入口的配置方法](docs/usage.md#安装与配置)

进入要处理的项目目录后运行 `nca`。Windows ZIP 打开的独立窗口默认为 80 列 × 23 行，可在 `/settings` 中修改或恢复默认尺寸。要留在当前终端，运行 `nca --inline`。[Windows 启动与窗口设置](docs/usage.md#windows-x64)

用源码体验时，在仓库根目录按开发指南安装依赖后运行 `pnpm start`。[从源码启动](docs/development.md#本地开发与调试)

也可以用 `nca -C <path>` 选择工作区。用 `--profile <name>` 指定已配置的模型，进入会话后用 `/model` 切换下一轮模型，用 `/settings` 核对配置来源。[模型 profile](docs/usage.md#在多个模型之间切换)

### 试一条任务

以本仓库为例，在 nca 的输入框中发送这条消息。

> 请运行 `pnpm test`，告诉我实际执行的命令、退出码和失败用例。

等运行结束，在输入框键入 `/review` 打开「验证」。按 ←、→ 选择测试命令，终端会立即显示目录、退出码和日志。按 Tab 切换到「改动」，也可以直接用 `/diff` 打开 Git 差异。看完按 Esc 回到对话。[审阅改动和验证](docs/usage.md#审阅改动和验证)

要先规划跨文件改动，键入 `/plan`，再发送目标。可以回答澄清问题、修订计划，最后选「批准并实施」。用 `/projects` 浏览最近工作区，用 `/doctor` 检查本地环境。[规划与提问](docs/usage.md#规划与提问)
