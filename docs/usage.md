# Nano CLI Agent 使用手册

Nano CLI Agent（nca）在终端里协助你阅读项目、修改文件和运行验证命令。在目标目录运行 `nca`，也可以在当前终端用 `nca -C <path>` 指定执行目录。

## 安装与配置

选择与平台对应的发布包并完整解压。发布包包含 Node.js、运行依赖和 `.nca/settings.example.json`，安装时可以离线。安装程序会创建初始用户设置，并在升级时自动更新兼容的旧版 `settings.json`。如果同一网关下原有模型使用不同的密钥，安装程序会报告发生冲突的网关，并保留已有设置和当前版本。

### Windows x64

1. 完整解压 `nano-cli-agent-<版本>-windows-x64.zip`，运行其中的 `install.cmd`。
2. 安装完成后重开终端，让用户 PATH 生效。程序保存在 `%USERPROFILE%\.nano-cli-agent\install`。
3. 切到目标目录。运行 `nca` 会通过 `wt.exe` 打开独立的 Windows Terminal 窗口。要在当前终端或 VS Code 集成终端运行，用 `nca --inline`。

```powershell
Set-Location 'C:\work\project'
nca --inline
```

`--inline` 是 Windows ZIP 启动器的首个参数。后面可以接 `resume`、`--write-scope` 或 `--help` 等参数。内联方式将输入、输出、错误和退出码交给调用终端。从旧版 `agi` 升级后，使用 `nca` 启动。

独立窗口默认以 80 列 × 23 行打开。在 `/settings` 的窗口设置中输入新尺寸（例如 `100×30`）并按 Enter 保存，也可以恢复默认尺寸。下次打开独立窗口时会读取用户配置中的 `window`，其中 `columns` 和 `rows` 用终端字符格表示。`nca --inline` 的尺寸由当前终端控制。

### Linux x64

1. 解压 `nano-cli-agent-<版本>-linux-x64.tar.gz`，用普通账户在解压目录运行 `./install.sh`。
2. 命令安装到 `~/.local/bin/nca`，程序保存在 `~/.local/share/nano-cli-agent`。如果当前终端找不到 `nca`，先执行 `export PATH="$HOME/.local/bin:$PATH"`。
3. 准备网关配置，然后进入目标目录运行 `nca`。程序沿用当前终端。

Linux 发布环境为 Debian 13 x64（glibc 2.41）。受限本地执行需要非 setuid 的 `/usr/bin/bwrap` 0.12 或更新版本，并要求普通用户可以创建用户命名空间。隔离后端不可用时仍可聊天和使用只读文件工具。

### 从源码进入

在检出目录准备依赖和用户网关配置，运行 `pnpm start`。源码入口和安装版读取同一个用户配置文件。 [本地开发与调试](development.md#本地开发与调试)

### 配置模型网关

在 `/settings` 中进入「提供商与模型」，选择「新增网关」，或打开现有网关并选择「编辑网关」。打开「API Key」，选择「输入或替换 API Key」，然后选择「保存网关」。可以输入实际密钥，也可以填入 `${OPENAI_API_KEY}` 这样的环境变量引用。输入框会遮盖密钥。

在「配置文件」中可以打开用户配置、重新载入设置或生成示例配置。安装后的用户设置位于下表所示路径。从源码启动时，可以生成示例配置，或把 `.nca/settings.example.json` 复制到用户配置位置。示例包含 OpenAI 和 DeepSeek 官方网关及常用模型。 [配置示例](../.nca/settings.example.json)

| 平台 | 用户配置文件 |
| --- | --- |
| Windows | `%USERPROFILE%\.nano-cli-agent\settings.json` |
| Linux | `$XDG_CONFIG_HOME/nano-cli-agent/settings.json`。未设置绝对的 `XDG_CONFIG_HOME` 时使用 `~/.config/nano-cli-agent/settings.json`。 |

`providers` 按服务商组织模型。官方 OpenAI 使用 `type: "openai"` 和 `apiType: "responses"`，官方 DeepSeek 使用 `type: "deepseek"` 和 `apiType: "chat-completions"`。自定义网关选择 `type: "openai-compatible"`，并按网关支持的接口指定 `apiType`。同一网关下的模型共用 `baseURL` 和 `apiKey`。暂时不用的网关可以将 `apiKey` 留空。使用环境变量引用时，在启动 nca 的终端中设置对应变量。将实际密钥写入 JSON 时，请将文件保存在用户配置目录并限制访问。

`models` 的键是 profile 名称，在用户配置中必须唯一。每个模型用 `id` 指定网关接受的模型 ID，用 `name` 指定显示名称。交互模型要求 `toolCalling: true`。`contextWindow` 与 `maxOutputTokens` 以 token 为单位。模型支持推理档位时，用 `reasoningEfforts` 列出可选档位，用 `reasoningEffort` 指定默认档位。

网页搜索使用当前模型所属网关的地址和凭据。用户级 `webSearch` 默认开启，也可在 `/settings` 关闭。官方服务商默认启用模型搜索能力，可用模型上的 `webSearch: false` 关闭。兼容网关需要支持 Responses API 的网页搜索工具，并给对应模型设置 `webSearch: true`。在 `/status` 检查当前模型和搜索状态。

保存后运行 `nca doctor` 检查本地配置，或用 `nca doctor --check-gateway` 验证网关连通性。

### 在多个模型之间切换

项目可以在工作树根目录的 `.nca/settings.json` 指定默认模型，例如 `{"defaultProfile":"primary"}`。普通目录使用执行根。这个文件只接受 `defaultProfile`，名称引用用户配置中的模型。

模型选择按会话、`nca --profile <name>`、`NCA_PROFILE`、项目默认、用户默认的顺序生效。`/model` 打开选择器，也可直接输入 `/model <name>`。切换从下一轮生效，保留对话和会话中的作业。精确恢复会话会沿用选过的 profile，选择「使用启动配置」可清除会话内的选择。切换到较小窗口后，nca 会按需压缩较早对话，窗口仍不足时保留草稿并提示。

在 `/settings` 中用 ↑、↓ 选择分类，按 Enter 打开或保存，按 Esc 返回。可以选择当前会话的模型和推理档位，也可以保存用户默认值。手动编辑 JSON 后可在此重新加载，并查看当前设置和来源。

## 完成第一项任务

如果在已按项目说明安装依赖和构建的 Nano CLI Agent 检出中试用，可先验证助手能执行命令和回报结果。

> 请运行 `pnpm test`，告诉我实际执行的命令、退出码和失败用例。

在一个有 `README.md` 的 Git 项目中启动 nca。输入明确的目标、允许变动的文件和验证命令，再按 Enter。

> 请检查 README 的启动步骤，补充缺失的工作目录前提。只修改 README.md。修改后运行 `git diff --check`，报告实际退出码和改动位置。

1. 观察对话里的工具记录。在空白输入区按 Ctrl+O 查看当轮或最近一轮的工具详情，也可按 Alt+↑、Alt+↓ 选中单条记录，再用 Alt+Enter 展开。
2. 本轮结束后输入 `/review`。用 ←、→ 选择 `git diff --check` 的记录，直接查看命令、目录、退出码和日志。通过的命令应有实际退出码 `0`。
3. 按 Tab 切换到「改动」，选中 `README.md` 查看差异。要补充反馈，用 ↑、↓ 移到目标行，按 `C` 写批注，按 Enter 保存。再次按 Enter 将批注带回对话草稿。也可按 Esc 直接回到对话。
4. 需要稍后接着做时，在对话中用 `/status` 记下会话 ID，再用 `/exit` 退出。之后从同一工作目录恢复该会话。

## 规划与提问

1. 在空闲会话输入 `/plan`，然后发送任务目标。Plan 可以读取和搜索文件、查阅会话历史以及查询本地 Git，工作区保持只读。
2. 出现提问时用方向键选答案，或选「自由输入」后编辑回答。Enter 发送，选「取消问题」可继续补充需求。按 Esc 暂时关闭卡片，再输入 `/exit` 可带着待答问题退出。恢复同一个会话时会重新显示问题，也可以用 `/plan` 返回卡片。
3. 用 PgUp、PgDn 浏览计划正文和验收项。选「修订」后输入修改意见，或按方向键选「批准并实施」，从当前版本开始执行。检查到分支或提交已变化时，先重新规划再批准。实施时需要宿主权限的操作仍会显示审批。

可以用 `/plan exit` 离开规划模式。若上一轮交回的作业仍在运行，可在 `/review` 停止作业，再进入 Plan。

## 引用文件

引用能把项目文件的指定行段连同来源一起发送给模型。从光标处开始，按以下步骤操作。

1. 在输入开头或空格后键入 `@`，键入路径片段筛选文件。用 ↑、↓ 或 PgUp、PgDn 找到文件。
2. 选中文件时会自动预览。预览从第一行开始，最多读取前八行。
3. 按 Enter 把引用插入草稿，或按 Esc 回到原草稿。可手动改文件路径和行号，也可直接输入下列格式。

```text
请检查 @"README.md":L1-L4 是否准确描述工具用途。
请比较 @"docs/发布 说明.md":L12-L20 和 @"README.md":L1-L4。
```

第二行示例假设项目中已有 `docs/发布 说明.md`。路径使用双引号，内部空格和中文可以原样输入，目录分隔符使用 `/`。行号从 1 开始，包含末行。Git 项目从工作树根目录解析路径，并在选择器中列出已跟踪和未被忽略的文件。普通目录以启动时的执行目录为基准。

发送时会重新读取所选行段。较长的摘录可能标为部分内容。引用材料有 64 KiB 的总预算，已配置上下文窗口时还需符合当轮模型输入预算。文件改名或删除、选到二进制文件、行号失效或超出预算时，草稿会保留下来。修正路径或缩小行段后再发送。引用摘录会交给配置的模型网关，发送前请核对内容。

## 审阅改动和验证

`/diff` 打开「改动」，`/review` 打开「验证」。两个入口进入同一个审阅页，选中文件或记录后直接显示预览。页底提示当前位置能用的按键。按 Tab 切换页面，按 Esc 回到对话。

| 按键 | 操作 |
| --- | --- |
| ←、→ | 选择上一个或下一个文件或验证记录。 |
| ↑、↓ | 浏览差异行或验证输出。 |
| PgUp、PgDn | 分页浏览当前预览。 |
| Tab | 在「改动」与「验证」间切换。 |
| Esc | 回到对话。编辑批注或确认重跑时，先取消当前操作。 |

### 改动与行内批注

「改动」从 Git 读取当前工作树的暂存、未暂存和未跟踪变更，包括你在编辑器、Shell 或格式化器中改动的文件。子模块按提交变化展示。按 `G` 重新查询，`Y` 复制路径，`O` 在 VS Code 打开选中的文件。在普通目录可切换到「验证」查看会话记录。

1. 选中文件，用 ↑、↓ 移到想反馈的差异行，按 `C` 写批注。
2. 按 Enter 保存这条批注，或按 Esc 取消编辑。可继续查看其他文件并添加批注。
3. 在「改动」页按 Enter，将待发送的批注带回对话草稿。核对并补充你的要求，再从对话输入框发送。

在有批注标记的行上再次按 `C` 可以编辑。清空内容后保存即可删除该条批注。

### 验证与重跑

「验证」默认显示当前轮，空闲时显示最近一轮。按 `T` 切换当前轮和上一轮，按 `F` 在全部记录与未通过之间切换。轮次摘要来自会话记录，包含原始请求、已确认的补丁路径、冲突与待核实事项。要看文件差异，切回「改动」查看当前 Git 状态。

验证详情显示实际命令、目录和输入模式，有记录时也会显示权限、结束时间、退出码、终止说明和有限日志。「通过」表示退出码为 `0`。「运行中」表示作业仍可返回结果，选中后按 `S` 停止。「待核实」表示缺少可确认的最终结果。恢复会话后，已经结算的记录标记为「上次运行」。

要复测一次已结算的原始命令，在空闲且可写的会话选中它，按 `R` 核对命令、目录、输入模式和权限范围。核对后按 Enter 确认重跑，或按 Esc 取消。重跑沿用原命令的权限范围，仍按当前会话的授权流程执行，并留下独立结果。

## 恢复会话

发送第一条消息或进入 Plan 时会创建持久化会话。用 `/status` 查看完整会话 ID。退出后，使用相同的执行目录恢复会话，也可以用 `nca -C <path> resume` 指定目录。同一 Git 仓库里的不同执行目录或 Git worktree 各有自己的会话列表。

| 入口 | 浏览最近会话 | 精确恢复 |
| --- | --- | --- |
| nca 会话中 | `/resume` | `/resume <id>` |
| Windows ZIP 当前终端 | `nca --inline resume` | `nca --inline resume <id>` |
| Linux 或 Windows ZIP 独立窗口 | `nca resume` | `nca resume <id>` |
| 源码入口 | `pnpm start resume` | `pnpm start resume <id>` |

会话列表按最近活动排序。用方向键选择后，按 Enter 恢复。恢复首屏展示原始请求、已确认操作、待核实事项和上次验证。用 `/review` 核对命令结果，用 `/diff` 查看当前文件差异，再发送新消息继续。重新执行旧命令需要新的明确操作。原进程结束后，其作业和宿主授权随之结束。若另一个终端仍持有会话，可只读查看已保存记录。让占用会话的终端退出，再重新打开该会话即可继续写入。

用 `/rename <title>` 为当前会话命名。打开 `/resume` 后按 `/` 可按标题筛选，Enter 或 Esc 结束筛选编辑，再用方向键选择。`/archive` 归档并返回空白会话，之后可在 `/resume` 按 `A` 查看归档，选中后按 `U` 取消归档。用 `/projects` 浏览近期执行目录，选择后可恢复该目录的会话。切换目录会回收原会话的作业并以 `workspace` 权限打开目标。

按 Enter 后，nca 在接收本轮输入后才清空对应的草稿。引用预检失败、预检时切换模型或会话、日志写入失败时，仍可编辑原稿。忙碌时输入的下一条消息需要手动发送。截断、过滤或断流时，已显示的片段会标为部分内容，不会作为成功回答写回模型历史。

每个交互轮次最多发起 30 次模型请求，主模型、摘要、模型型网页搜索和重试按每次实际发送计数。主模型和摘要在收到正文前遇到限流或暂时故障时，最多补发一次。DeepSeek 的直接搜索 HTTP 单独记录。活动时间上限为 15 分钟，等待人工审批期间暂停计时。触及上限后，先看已确认的改动和待核实事项，再发送新消息继续。已经交回的后台作业仍可查看和停止。

同一模型步骤内，nca 等完整响应通过校验后再执行本地工具。相邻的独立只读查询最多同时执行四项，补丁、命令和作业操作依次派发。命令返回作业编号只表示已启动，需核实退出状态才能判断是否通过。

### 会话与输入记录

会话日志在本机以明文保存，包含对话、发送的文件摘录和执行结果。Windows 存在 `%USERPROFILE%\.nano-cli-agent\state`。Linux 使用 `$XDG_STATE_HOME/nano-cli-agent`，未配置绝对的 `XDG_STATE_HOME` 时使用 `~/.local/state/nano-cli-agent`。每个会话目录中的 `events.jsonl` 保存事件。意外退出截断尾行时，下次取得写入权的进程会先备份尾行再修复。损坏日志或较新格式会进入只读查看，以保留已有记录。

新写入的模型轮次使用 v4 日志，记录输入编号、模型配置摘要、实际请求尝试和工具调用与执行操作的对应关系。可继续打开 v1–v3 会话。旧版本程序可能只能只读查看升级前的记录。失败或取消后，直接继续与重开会话都根据最新确认的执行记录准备下一轮，不会自动重跑旧操作。

启动目录的 `.nano-cli-agent-history.jsonl` 另存已接纳的普通输入，供方向键跨会话回翻。删除该文件即可清除这份输入历史。Nano CLI Agent 仓库已通过 `.gitignore` 排除该文件。需要在会话内回查较早消息时，可以请 nca 搜索对话或读取某条工具结果。配置上下文窗口后，估算输入超过窗口的 80% 时会尝试摘要较早轮次，已有的对话和工具结果仍可回查。

## 工作区与宿主授权

默认写入范围是 `workspace`，作用于命令和补丁。会话执行根使用启动目录或 `-C <path>` 的真实路径。相对 `-C` 路径从调用命令的目录解析。每轮开始时读取当前 Git 工作树根目录的 `AGENTS.md`，普通目录则读取执行根目录下的同名文件。更新规则后会从下一轮生效。可在 `/status` 查看实际采用的规则路径。

| 平台 | `workspace` 下的本地执行 |
| --- | --- |
| Linux | 命令用 Bash。工作区和隔离的临时目录可写，区外普通文件按账户权限可读。联网和交互 PTY 需要宿主授权。区内嵌套挂载会阻止受限启动。 |
| Windows | 命令优先用 PowerShell 7，回退到 Windows PowerShell 5.1。首次受限写入会在当前用户拥有的 NTFS 工作区设置持续保留的 ACL 和 Low 完整性标签。读取和联网沿用宿主账户权限。 |

可以在对话中请 nca 读取或搜索文件、应用补丁、运行 Shell 命令，或者运行一段 JavaScript 或 Python。JavaScript 使用 nca 的 Node，Python 需要系统中有可用的解释器。

工作区应放在 nca 和 Node 运行文件之外。Linux 受限工作区还需与显式配置文件分开。跨边界的硬链接可能共享写入影响，结构化补丁会拒绝修改具有多个硬链接的文件。[Windows 执行边界及历史验收记录](https://github.com/georgehuan1994/nano-cli-agent/blob/5e5133120ecc853c94deb94e695f77c34abe01ac/docs/local-execution-implementation-plan.md)

遇到需要宿主权限的操作时，审批面板会展示目标、目录与申请理由。默认选中拒绝。用方向键选择并按 Enter 确认。按 Esc 或 Ctrl+C 取消当前轮次。

| 选择或命令 | 影响 |
| --- | --- |
| 仅本次 | 授权当前请求。该请求启动的宿主作业可以继续运行。 |
| 本会话 | 将默认写入范围切换到 `host`，命令和补丁按当前系统账户权限执行。 |
| 拒绝 | 拒绝当前宿主请求。 |
| `nca --write-scope host` | 启动时选择 `host`。Windows ZIP 当前终端写作 `nca --inline --write-scope host`。 |
| `/permissions workspace` | 恢复工作区限制，撤销会话宿主权限，并停止所有仍在运行的宿主作业，包括仅本次批准启动的作业。 |

用 `/permissions` 查看操作模式、写入范围、最近审批和撤权结果。用 `/doctor` 查看 Node、Git、本地执行、会话目录、配置和 VS Code 的检查结果。配置损坏时也可直接运行 `nca doctor`。运行 `/doctor --check-gateway` 或 `nca doctor --check-gateway` 会额外向当前网关发起一次连通检查。

## 常见问题

| 现象 | 检查方法 |
| --- | --- |
| 找不到 `nca` | Windows 安装后重开终端。Linux 检查 `~/.local/bin` 是否在 PATH。 |
| Windows 提示无法打开 Windows Terminal | 在当前交互终端运行 `nca --inline`，或检查 Windows Terminal 是否安装且启用了 `wt.exe` 应用执行别名。 |
| 提示需要交互终端 | 在支持交互输入的实际终端中启动 nca。Windows 使用 ZIP 时可选择内联入口。 |
| 启动提示缺少网关配置 | 在 `/settings` 的「提供商与模型」中打开所选模型所属网关，核对网关地址和 API Key。 |
| 搜索不可用或返回 HTTP 401 | 核对当前模型的搜索能力、用户搜索开关和对应服务商的 API Key，再用 `/status` 查看搜索状态。 |
| 「改动」找不到 Git 工作树 | 核对启动目录和 PATH 上的 Git。普通目录可以继续查看「验证」与轮次记录。 |
| 按 `O` 无法打开 VS Code | 检查 PATH 上的 VS Code 命令。可以继续在终端查看差异。 |
| 找不到旧会话 | 回到原来启动时的实际目录和 Git worktree，再运行 `nca resume` 或使用完整会话 ID。 |
| Linux 的本地执行不可用 | 检查 `/usr/bin/bwrap` 的版本和用户命名空间支持。聊天与只读文件工具仍可继续使用。 |

## 命令与快捷键速查

### 在系统终端输入

用实际会话 ID 替换示例中的 `<id>`。默认写入范围为 `workspace`，也可通过 `--write-scope workspace` 显式指定。

| 操作 | Linux 或 Windows ZIP 默认入口 | Windows ZIP 当前终端 | 源码 |
| --- | --- | --- | --- |
| 打开新会话 | `nca` | `nca --inline` | `pnpm start` |
| 浏览可恢复的会话 | `nca resume` | `nca --inline resume` | `pnpm start resume` |
| 按 ID 恢复 | `nca resume <id>` | `nca --inline resume <id>` | `pnpm start resume <id>` |
| 以宿主权限启动 | `nca --write-scope host` | `nca --inline --write-scope host` | `pnpm start --write-scope host` |
| 选择执行目录 | `nca -C "./my project"` | `nca --inline -C "./my project"` | `pnpm start -C "./my project"` |
| 本地诊断 | `nca doctor` | `nca --inline doctor` | `pnpm start doctor` |
| 查看启动参数 | `nca --help` | `nca --inline --help` | `pnpm start --help` |

### 在 nca 输入框里操作

在空白输入区键入 `/` 查看命令。↑、↓ 选择，Enter 运行，Tab 把命令补到输入框以便编辑参数。空白输入区按 `?` 可以查看快捷键帮助。

| 命令 | 用途 |
| --- | --- |
| `/help` | 查看按键和命令。 |
| `/status` | 核对实际目录、`AGENTS.md`、模型、会话 ID、权限和可用配置。 |
| `/permissions` | 查看操作模式、写入范围和宿主审批结果。 |
| `/permissions workspace` | 收回宿主授权并停止该会话的宿主作业。 |
| `/plan`、`/plan exit` | 进入或离开 Plan，重新打开已保存的提问或计划。 |
| `/model [name]` | 选择下一轮要使用的命名 profile。 |
| `/settings` | 管理网关及其凭据、模型、推理档位、网页搜索和 Windows 独立窗口尺寸，打开或重新载入用户配置。 |
| `/projects` | 选择最近使用的执行目录。 |
| `/home` | 跳到对话开头。 |
| `/new` | 在当前目录打开新会话，从 `workspace` 权限开始。 |
| `/resume`、`/resume <id>` | 浏览当前目录的会话，或用完整 ID 精确恢复。 |
| `/rename <title>`、`/archive` | 为当前会话命名或归档。 |
| `/doctor [--check-gateway]` | 检查本地环境，可显式检测网关连接。 |
| `/diff` | 打开终端审阅的「改动」页，查看当前 Git 差异和添加行内评论。 |
| `/review` | 打开终端审阅的「验证」页，查看实际命令、退出码和日志。 |
| `/exit` | 退出 nca。直接输入 `exit` 或 `quit` 也可使用。 |

| 按键 | 用途 |
| --- | --- |
| Enter、Shift+Enter | 发送草稿、插入换行。运行中可以继续编辑草稿，等本轮结束后再发送。 |
| `@` | 在光标处打开文件选择器。选中文件时自动预览，按 Enter 插入引用。 |
| ↑、↓ | 在输入框边界翻阅历史。回到最新位置可找回未发送的草稿。 |
| PgUp、PgDn、Ctrl+End | 分页滚动内容，用 Ctrl+End 回到对话底部。 |
| Ctrl+O、Alt+↑/↓、Alt+Enter | 批量展开最近工具详情、选中工具、切换单条详情。Ctrl+O 从空白输入区使用。 |
| F6、F7 | 切换对话与交互终端焦点、切换 PTY 作业。PTY 获得焦点时，Ctrl+C 交给子终端。 |
| Esc | 优先关闭面板或工具详情。轮次运行且没有需要关闭的面板时，500 毫秒内按两次 Esc 中断。 |
| Ctrl+C | 在对话中中断活动轮次并保留草稿。空闲时关闭面板或清空草稿，空白输入且无面板时在两秒内按两次退出。 |
