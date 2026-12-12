# M3.6 行内差异与验收证据

2026-12-12，在 `b07df91` 之后的开发工作区复核。对应[实施路线图](../nca-coding-agent-implementation-plan.md#m36--p1-行内-diff-与补丁证据)中的 T4、R4、V2 与 V3。终端使用方法见[选择检查和复验](../usage.md#选择检查和复验)。

## 编辑与三种差异

| 观察点 | 核对结果 |
| --- | --- |
| 读取后有人修改另一页 | [Windows 磁盘夹具](../../src/agent/execution/windows/files.test.ts)读取约 80 KiB 文件的首行后修改末尾。批次零写入，重读后保留外部内容、BOM、CRLF 与末行状态。缺文件、第二段歧义、上下文未命中和二进制分别报告原因。 |
| 第一份写入后第二份发生冲突 | 首份有实际差异，第二份保留外部修改。复读后只改第二份，两个文件各写一次。[取消与断线测试](../../src/agent/execution/patchResult.test.ts)另测未派发目标、丢包和损坏回执。 |
| 模型读取与界面预览 | [重开会话](../../src/agent/sessions/readVersions.test.ts)后，已接纳的文件引用和 `readFile` 都能让旧读版本的写入失败。仅预览或放弃草稿不推进模型读版本。 |
| 当次操作 | [差异生成](../../src/agent/execution/patchEvidence.test.ts)核对增、删、改、移动、多段行号、无末尾换行、Unicode 截断和二进制。[OpenTUI](../../src/ui/terminal.test.ts)核对 80×23 下折叠行、展开差异、冲突和语义色。 |
| 轮次与工作树 | [轮次审阅](../../src/agent/sessions/review.test.ts)中，同轮改动再还原，两个操作仍可展开，完整证据的净变化为空。版本断裂、无收据或 Shell 参与会标明边界。[工作树测试](../../src/agent/sessions/worktreeReview.test.ts)单独核对 staged、unstaged、untracked、批注和只读行为。 |

会话 v6 只保存已确认操作的有界差异。文件不超过 1 MiB 时可以从读取句柄继续计算全文件 SHA-256，较大文件只在覆盖完整字节时登记版本。预览保留两行上下文，单个文件最多 256 行、16,384 个 UTF-16 码元，单行最多 1,024 个码元。文件超过 2 MiB、10 万行或耗尽计算预算时，保留摘要并标注截断。单批差异证据预算 256 KiB。预算用尽后仍保留已写路径，证据不足的路径不能据此宣称净变化为空。

## 标题筛选回环

独立临时工作区使用真实 Windows 受限执行后端、`SessionRuntime`、`SessionStore` 和 `node:test`。本地回环模拟模型回复，没有使用真实网关。输入如下。

```text
/verify-change --test picker.test.js --file picker.js --expect "筛选 Beta" --fix -- 实施标题筛选
```

`picker.js` 使用 CRLF，筛选 `Alpha、Beta、Beta`。断言覆盖混合大小写 `beTa`、无命中 `zzz`、清空筛选以及同名标题。测试文件未改动。

| 阶段 | 当次算法 | 命中用例 | 真实进程 |
| --- | --- | --- | --- |
| 基线 | 双方转小写后比较 `indexOf` | 4/4 | `running → exited 0` |
| 第一次补丁 | 直接调用 `includes` | 3/4，新增失败定位到 `picker.test.js:5:1` | `running → exited 1` |
| 唯一一次修正 | 双方转小写后比较 `includes` | 4/4 | `running → exited 0` |

总共 3 次模拟模型请求。3 份检查和 2 份写入各有独立的操作 ID。两份补丁均位于首行，各增删 1 行，摘要与磁盘字节匹配。原日志 24 条事件，重启没有重放。外部编辑后审阅仅新增一条 `check.invalidated` 并指向复验操作。恢复原字节再重启仍为已过期。用户确认重跑会产生新的检查收据。

## 失败归因与边界

- [检查入口和报告](../../src/agent/sessions/verification.test.ts)覆盖空集、跳过、伪造 TAP、断言未命中、日志截断、依赖缺失、CLI 帮助和 ESLint 输出。类型检查将已有错误行号移动与跨文件新增错误分开。归属不确定的诊断不会自动触发修正。
- [调度回环](../../src/agent/sessions/changeChecks.test.ts)核对复验仍失败、越界修正、空集、真实作业结算与重开后人工重跑。[操作配对](../../src/agent/sessions/checkLedger.test.ts)验证 J1 晚到成功不会覆盖 J2 失败，探索命令不计入验收。最终答复与 `/review` 读取同一份检查记录。
- 每种检查最多一个入口。显式文件、入口、常用根配置和锁文件、所选工具入口及 Git 身份参与版本核对，单次总量上限 16 MiB。项目级 TypeScript 仍会报告跨文件问题，但没有遍历所有传递依赖。工作区其他文件的变化不能靠这份摘要排除。`--diff` 只检查选定路径的未暂存差异。
- Windows 受限工作区实测了源码与编译后的 TypeScript 定向测试、ESLint、类型检查。测试在单一 Node 进程中运行，使用原生类型剥离及工作区相对导入解析。依赖额外转译、子进程或外部权限的测试可能受阻。Linux 路径采用 tsx，尚未实机复验。
- 自动修正只接受一次范围内的更新补丁，不允许借机运行命令、删除、移动或请求宿主权限。修正后仍有失败时保留真实状态。流程不根据模型的文字声明完成计划卡中的自然语言验收项。

## 环境与复跑

Windows x64，管理员组账户，Node 26.15.0。原仓库执行 `pnpm check`、`pnpm build` 与 `git diff --check`。为避开工作区 Windows 完整性级别对临时文件和终端宿主的影响，在独立副本逐文件比对 SHA-256，按锁文件离线安装依赖，使用字节一致的独立 Node 文件运行 `pnpm build`、`pnpm test`。全量 300 项，298 项通过，0 项失败，2 项 Linux 文件系统专用测试跳过，9 项 ConPTY 测试通过。

```powershell
pnpm check
pnpm build
pnpm test
pnpm test:package:windows
git diff --check
```

Windows 安装包端到端测试最终 2 项通过。前两轮使用系统临时目录时，首个 ConPTY 宿主在 8 秒启动期限内未就绪，Git 审阅用例均通过。第三轮仅将测试进程的 `TEMP` 和 `TMP` 指向 E 盘的独立临时目录，原超时和断言保持不变。工作区边界、宿主审批、终端回收、Git 差异、批注和确认重跑均通过。首次启动超时的原因仍待定位。

真实模型独立完成率、Windows 普通账户及 Linux 安装包验收另计。后续先做 [M3.6.1 视觉与交互重构](visual-and-interaction.md)，再接入 [M3.7 文件预览与工作树审阅](../nca-coding-agent-implementation-plan.md#m37--p2-文件预览与工作树审阅联动)。
