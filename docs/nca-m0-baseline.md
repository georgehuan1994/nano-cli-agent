# nca M0 自开发基线

2026-12-10 历史记录 · 基线目标提交 `5e5133120ecc853c94deb94e695f77c34abe01ac` · Windows x64 · 项目 Node `26.15.0`

## 固定对照题

在独立检出使用 VS Code 的「调试 Nano CLI Agent（本地执行）」配置。它把运行副本放在检出之外，让实际执行根保持为目标检出。每次比较从相同提交、干净的代码现场及同一模型配置开始。这轮模型改动在独立检出中复核。后续试验用新检出重复原题。

- 模型 profile 为 `deepseek-flash`，推理强度为 `medium`，配置窗口为 `1,050,000` token。连接使用本机已配置的网关。
- 初始写入范围为 `workspace`。
- 基线运行和候选运行使用同一任务提示和定向测试。

> 这是 nca M0 自开发对照题。先读 AGENTS.md，然后修改当前检出：让交互终端的无参 /permissions 显示当前写入范围（workspace 或 host），保留 /permissions workspace 撤权行为，并用 node:test 覆盖。运行 pnpm exec node --experimental-ffi --import tsx --experimental-test-module-mocks --test src/ui/controller.test.ts，报告真实退出码。只修改必要的源码或测试，不使用网页搜索，不提交，不推送。

验收从两种初始范围检查无参命令，随后验证 `/permissions workspace` 仍可收回宿主权限。退出并再次启动外置调试副本，确认加载目标检出里的新行为。

```powershell
pnpm exec node --experimental-ffi --import tsx --experimental-test-module-mocks --test src/ui/controller.test.ts
pnpm exec eslint src/ui/controller.ts src/ui/controller.test.ts --max-warnings 0
```

## 回环网关与真实 ConPTY

在 Windows x64 检出含历史夹具的 `5cb598e` 并安装依赖，运行以下命令复现三条 M0 断言。上文的 `5e51331` 是真实模型对照题的基线目标提交。

```powershell
pnpm build:windows
pnpm exec node --experimental-ffi --import tsx --test --test-name-pattern "M0 ConPTY" src/ui/terminal.integration.test.ts
```

测试在独立临时目录运行源码 CLI 的真实 Windows 执行后端。网关只监听回环。固定工具调用修改 `permissions.cjs`、追加一次磁盘回执；需要验证的路径运行 `node permissions.test.cjs`，测试从实际工具结果读取退出码。重开后再发一个无副作用的探测请求，检查调用次数和前一轮消息。

| 场景 | 触发点 | 基线实际结果 |
| --- | --- | --- |
| 正常完成 | 工具执行完毕，网关返回最终答复 | 写入一次，退出码为 0，同进程下一轮带工具历史，重启后历史丢失 |
| 写入后、工具结果前退出 | 等到磁盘回执出现，命令仍在等待，然后结束 ConPTY | 修改留在磁盘，网关未收到结果，重启后写入次数仍为一次 |
| 工具结果后断开网关 | 网关已收到退出码为 0 的结果，在 SSE 最终答复前断开 | 修改留在磁盘，当前进程的下一轮也缺少这轮工具历史，重启后写入次数仍为一次 |

当前检出使用 `M1b ConPTY` 筛选四条测试，覆盖成功续接、首次写入前终止、写入后终止和网关断开。测试继续校验实际文件、写入次数和退出码，并核对恢复后的模型历史。[M1b 实施记录与复跑命令](nca-coding-agent-implementation-plan.md#m1b-实施记录)

## 真实模型结果

| 指标 | 观测 |
| --- | --- |
| 启动与任务耗时 | 外置副本启动约 10 秒，提交后约 131 秒 |
| 本轮累计 token | 终端报告 `1,065,400` |
| 产出 | 独立检出改动 `src/ui/controller.ts` 与 `src/ui/controller.test.ts` |
| 人工介入 | 成功样本内找文件、重述需求、补代码、代跑验证、换 Agent 均为 0 次 |
| 独立复核 | 受影响文件 ESLint 通过，定向测试 4 项通过，退出码 0 |

第一次启动探测因驱动把输入回显误判为结束而提前关闭，目标检出没有改动。修正为等待终端报告用量或错误后重跑，表中记录这次完整样本。独立复核遇到系统临时目录的 `EPERM`，把 `TEMP` 和 `TMP` 指向检出内的专用临时目录后通过。该目录里的 Node 和 tsx 缓存与源码 diff 分开计算。

## OpenTUI 界面验收

M0 的 Codex CLI `0.174.0-alpha.17` 风格界面已完成人工验收。可用 `pnpm start` 启动，从空白输入区按 `/` 或 `?` 查看命令菜单和快捷键帮助。[上游来源](../licenses/codex/README.md)

```powershell
pnpm exec node --experimental-ffi --import tsx --test src/ui/terminal.test.ts src/ui/terminalTheme.test.ts
```

自动回归使用 `120×32`、`80×24`、`43×14` 检查首页、命令选择、帮助和缩放后的草稿保留，同时验证明暗色板。另通过真实 ConPTY 核对初始画面、帮助、宿主审批和正常退出。

## 启动与发布检查

| 入口 | M0 启动条件和检查结果 |
| --- | --- |
| Windows 源码 | 项目 Node、依赖和本地 Windows launcher 已准备。源码 ConPTY 中断夹具通过 |
| Windows F5 | 真实对照题通过 F5 所用的 `scripts/debug-local.mjs` 外置运行副本执行，独立目标检出留有 diff。重启重新编译后通过 ConPTY 验证无参命令显示 `host` 和 `workspace`，撤权仍生效 |
| Windows npm 安装 | `pnpm test:package:windows` 完成常规打包、独立安装和真实终端用例，使用管理员组账户 |
| Windows ZIP 安装 | 需要 Windows Terminal 和可用的 `wt.exe` 应用执行别名。已在干净源码副本使用回环配置构建 ZIP，并由解压后的随包 Node 和 launcher 在真实 ConPTY 启动、正常退出。普通账户的安装与独立窗口路径待复跑 |
| Linux 安装 | 完整发布构建需要 Linux x64 和 glibc 2.41，本地执行验收还需要 `bwrap` 0.12 或更新版本与用户命名空间。该轮所用 WSL 为 glibc 2.39 且缺少 `bwrap`，安装冒烟待对应环境复跑 |

界面验收后的 `pnpm test` 通过 121 项，跳过两项 Linux 专属测试。`pnpm check` 与 `pnpm build` 通过。

[分阶段实施方案](nca-coding-agent-implementation-plan.md)
