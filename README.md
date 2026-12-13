# Nano CLI Agent

Nano CLI Agent（`nca`）是一个全屏终端助手。它支持 OpenAI、DeepSeek 和自定义兼容网关，可以读取项目文件、应用补丁、运行命令，并保留会话与验证记录供审阅和续接。

<a href="screenshots/nca-default-window.png"><img src="screenshots/nca-default-window.png" width="640" alt="Nano CLI Agent 的 Windows 默认独立窗口（80 列 × 23 行）"></a>

[使用指南](docs/usage.md) · [开发指南](docs/development.md) · [实施路线图](docs/nca-coding-agent-implementation-plan.md)

## 快速上手

### 安装

| 平台 | 安装方式 |
| --- | --- |
| Windows x64 | 完整解压 ZIP，在解压目录运行 `.\install.cmd`，然后重开终端。 |
| Linux x64 | 解压 `tar.gz`，在解压目录以普通用户运行 `./install.sh`。如果终端找不到 `nca`，运行 `export PATH="$HOME/.local/bin:$PATH"`。 |

### 配置并启动

首次安装会创建用户配置。升级只接受当前格式的 `settings.json`（`schemaVersion` 为 `2`），保留已有有效配置。会话只支持统一的 v6 日志，其他格式需要新建会话。启动后在 `/settings` 的「提供商与模型」中为所选网关填写 API Key 或 `${变量名}`，然后在「默认模型」中选定日常使用的模型。从源码运行时可在 `/settings` 生成示例配置。 [配置示例](.nca/settings.example.json) · [网关配置和文件位置](docs/usage.md#配置模型网关)

进入要处理的项目目录后运行 `nca`。Windows ZIP 打开的独立窗口默认为 80 列 × 23 行，可在 `/settings` 中修改或恢复默认尺寸。要留在当前终端，运行 `nca --inline`。[Windows 启动与窗口设置](docs/usage.md#windows-x64)

用源码体验时，在仓库根目录按开发指南安装依赖后运行 `pnpm start`。[从源码启动](docs/development.md#本地开发与调试)

也可以用 `nca -C <path>` 选择工作区。用 `--profile <name>` 指定已配置的模型，进入会话后用 `/model` 切换下一轮模型，用 `/settings` 管理默认模型、推理档位、网页搜索和窗口尺寸。 [模型 profile](docs/usage.md#在多个模型之间切换)

### 试一条任务

以本仓库为例，在 nca 的输入框中发送这条消息。

> 请运行 `pnpm test`，告诉我实际执行的命令、退出码和失败用例。

等运行结束，在输入框键入 `/review` 打开「验证」。按 ←、→ 选择测试命令，终端会立即显示目录、退出码和日志。按 Tab 切换到「改动」，也可以直接用 `/diff` 打开 Git 差异。看完按 Esc 回到对话。[审阅改动和验证](docs/usage.md#审阅改动和验证)

点击助手回复中的项目文件链接，或按 F4 阅读链接目标。在 `/diff` 选中文件后按 P，可查看工作树里的实际正文。按 `/` 查找，按 Esc 逐层返回。终端达到 120 列时可以对照左侧的对话阅读。浏览不会把正文发给模型。[只读文件预览](docs/usage.md#只读文件预览)

要先规划跨文件改动，键入 `/plan`，再发送目标。可以回答澄清问题、修订计划，最后选「批准并实施」。用 `/projects` 浏览最近工作区，用 `/doctor` 检查本地环境。[规划与提问](docs/usage.md#规划与提问)

对话里直接预览已写入的增删行。用 Alt+↑/↓ 选中工具步骤，Alt+Enter 查看详情。输入区为空时按 Ctrl+O 可展开最近一轮的全部步骤。后台命令结算后更新原行，普通命令的「退出 0」只表示进程退出码。上滚后按 Ctrl+End 或点击「回到底部」继续跟随。[对话时间线和工具步骤](docs/usage.md#对话时间线和工具步骤)

展开 `applyPatch` 能看到当次实际写入的行内 diff。要让 Nano 在修改前后执行同一组检查，可以发送 `/verify-change --test src/picker.test.ts --file src/picker.ts --lint --types -- 为标题筛选补上大小写测试`。请把路径换成项目里的实际文件。仅在明确加上 `--fix` 时，流程才会尝试一次自动修正。[选择检查和复验](docs/usage.md#选择检查和复验)
