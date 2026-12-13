# M3.7 文件预览与工作树审阅联动验收记录

2026-12-13，以 `8c818a1` 为基线。**功能已实施，Windows 普通账户的默认独立窗口仍待验收。** 本轮按[路线图](../nca-coding-agent-implementation-plan.md#m37--p2-文件预览与工作树审阅联动)验证文件阅读、窗口与焦点、异步归属。沿用 OpenTUI、会话 v6 和配置 v2，没有新增配置或持久化阅读状态。[操作说明](../usage.md#只读文件预览)

## 三项交付

| 验收项 | 实测行为 | 结论和证据 |
| --- | --- | --- |
| 文件阅读与返回 | 点击助手链接或按 F4 进入，中文、空格、编码字符和链接片段能定位到文件。查找表格文字后按 Enter、Esc，回到原提问、工具行与未发草稿的中间光标。`/diff` 按 P 读取当前工作树正文，Esc 回原文件、差异行和批注。 | 功能通过。[链接与阅读位置](../../src/ui/terminalReading.test.ts) · [阅读器](../../src/ui/terminalFileReader.test.ts) · [真实磁盘边界](../../src/agent/sessions/filePreview.test.ts) |
| 单面板和并排布局 | 120×32 和 150×35 左侧对话、右侧文件或改动。收窄到 80×23、43×14 后只显示当前面板。放宽后保留查找词、命中和光标。期间作业失败更新原条目，审批绘制前的 Enter 不生效，默认拒绝，关闭后继续阅读。F6 不会穿透阅读层。 | 四种尺寸与六组色板通过。检查可见文字、样式及按键归属。[挂载测试](../../src/ui/terminal.test.ts) · [安装包 ConPTY](../../src/ui/terminal.integration.test.ts) |
| 异步结果归属 | 让慢请求忽略取消并逆序完成。测试换路径、同路径连续刷新、关闭、切会话、换目录和同一提交切分支。真实 Git 差异加载中快速切文件、切 Tab 和重复刷新，最终只显示当前选择。旧来源在读文件前被拒绝。 | 归属测试通过，平台覆盖见下表。[控制器](../../src/ui/controller.test.ts) · [工作树](../../src/ui/terminalReview.ts) · [预览请求](../../src/ui/terminalPreview.ts) · [宿主回执](../../src/ui/reviewEditor.test.ts) |

### 读取边界

- [文件服务](../../src/agent/sessions/filePreview.ts)以 Git 根或普通执行根定位，复用执行会话的只读文件后端和已打开文件的路径核对。测试包含越界绝对路径、`..`、Git 元数据、Windows 备用数据流、目录联接和 Linux 符号链接。二进制、空文件、已删除、读取失败、截断均有可退出状态。
- 首版从第一行加载，最多 512 行或 16 KiB UTF-8。长中文行按完整字符截断，查找针对已加载并清理控制字符的原文。Markdown 默认排版，命中时显示原文和命中序号。复杂表格或列表改变布局时按块内相对位置近似定位，恢复原宽且未主动滚动时复用原始位置。
- 阅读不创建模型输入、授权或工具记录。恢复会话后浏览已被外部修改的文件，日志长度和模型请求数保持不变，随后写入仍须通过原有的版本检查。[读版本回归](../../src/agent/sessions/readVersions.test.ts)覆盖这一点。`@` 引用仍在显式发送时单独解析。

### 本轮复验中修复的问题

1. 长段落每次缩窄后重新取折行行首，反复打开右栏会渐渐偏离原文。现在保存原文列，主动滚动后才重新定位。120×32 连续开关四次，首行保持 `行0297`。80×23 隐藏对话时有后台追加，返回后首行保持 `行0616`。
2. 在差异尚未读完时切到「验证」，旧结果不能覆盖当前页，回到「改动」还必须重新读取缺失的差异。已覆盖快速切换、刷新过程中再次刷新、选中文件不变及 Git 分支变化。

## 环境与证据

| 入口 | 结果 |
| --- | --- |
| Windows x64，Node 26.15.0，pnpm 11.25.0 | `pnpm check`、`pnpm build`、受影响文件 ESLint 和 `git diff --check` 通过。全量 `pnpm test` 共 340 项，338 通过，2 项 Linux 专用测试跳过，0 失败。为隔离 NTFS 硬链接运行时的临时目录权限，在独立副本核对文件 SHA-256、锁文件离线安装和相同字节的 Node 后执行全量与安装包测试。 |
| Windows npm 安装包，ConPTY | `pnpm test:package:windows` 的宿主与审阅两项回环通过。80×23 打开 `操作 说明.md`、查到表格里的 `tablematch`，120×32 同屏核对草稿和命中。返回后阅读未暂存正文、批注、重跑验证。比较浏览前后的请求计数、工作文件和 Git 索引。账户属于 Administrators。 |
| Windows ZIP 与 VS Code 1.148.0 集成终端 | `pnpm release` 通过。用隔离用户目录和扩展测试宿主启动实际终端，136×14。先运行构建产物，最终从解压后的 ZIP 用随包 Node 运行 `launch.mjs --inline`。回环答复、F4、查找、返回草稿、`/diff`、P、两次返回均通过，每轮网关请求 1 次。测试使用终端输入和输出事件，未测人工快捷键冲突和识别耗时。 |
| Linux x64，WSL2，普通用户 UID 1000 | 相同源码和锁文件，构建通过。全量 340 项，314 通过，26 项 Windows 专用测试跳过，0 失败。实际 PTY 运行 `dist/cli.js`，重建 15 个画面，覆盖 80×23 → 120×32 → 80×23 → 43×14 → 120×32、查找、草稿、混合差异与正文。请求计数 1 → 1，文档、工作文件、暂存内容和索引未变，退出码 0。 |

### 复跑入口

在仓库根目录使用锁文件指定的 Node 26 和 pnpm。定向用例使用临时资源和模拟网关，不需要真实 API Key。

```sh
pnpm exec node --experimental-ffi --import tsx --experimental-test-module-mocks --test src/agent/sessions/filePreview.test.ts src/agent/sessions/readVersions.test.ts src/agent/sessions/worktreeReview.test.ts src/ui/controller.test.ts src/ui/reviewEditor.test.ts src/ui/terminalReading.test.ts src/ui/terminalFileReader.test.ts src/ui/terminal.test.ts
pnpm check
pnpm build
pnpm test
```

在 Windows 上运行 `pnpm test:package:windows` 复跑安装包回环。普通账户另加 `--require-standard-account` 核对账户条件。Linux PTY 和 VS Code 的额外联调使用临时夹具，未加入上述自动化命令。

### 长对话耗时

Windows 上用 OpenTUI 0.9.17 的 120×32 测试渲染器挂载 300 条中英混排消息。第 296 条有一增一删的补丁，末条含文档链接。两批交换先后顺序，每版 10 个独立进程。下表以毫秒计，使用每批全部样本合并后的中位数。输入测量预热两次，再记录 40 次按键到 `flush` 的第 38 个有序值。文件样本为临时 Git 工作树内的 `docs/审阅 说明.md`，2,037 字节，包含真实文件读取、Git 身份复核和正文绘制。

| 测量 | M3.6.1 | M3.7 |
| --- | ---: | ---: |
| 挂载至首帧 | 60.87 | 62.74 |
| 按键到重绘 P95 | 31.94 | 31.49 |
| Alt+Enter 首次展开补丁 | 16.60 | 23.24 |
| F4 首次打开文件 | 无此入口 | 187.64 |
| G 重新读取 | 无此入口 | 172.21 |

首次展开的样本集中在约 16 ms 和 31 ms。达到 30 ms 的次数分别为 4/10 和 5/10。反序一批的中位数为 16.43 和 16.36 ms，未稳定复现首批差距。部分采样与全量验证并发，结果不含真实终端绘制和人工操作时间。

## 未验项

- Windows 普通账户需要按[发布验收](../development.md)从 ZIP 默认独立窗口完成首轮、预览、返回及恢复。当前运行者属于 Administrators，安装包和窗口参数测试不能覆盖普通账户首轮。[M3.6.1](m361-evaluation.md)中 Windows Terminal 和 VS Code 的人工操作时间对照仍未完成。
- 两个可用的 WSL 环境均为 glibc 2.39。`pnpm test:package:linux` 在发布环境检查处停止，要求 glibc 2.41。保留原检查，Linux 结果只覆盖构建、测试和真实 PTY。
- 模型响应使用本地回环。真实模型十题、跨版本实际安装升级和日用达标率不计入本次功能通过数。
