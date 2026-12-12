# M3.4 离线成品验收

[V0 判分要求](orchestration-and-verification.md#v0--p0-建立能判定成品的对照) · [历史试跑](../nca-coding-agent-implementation-plan.md#m3-实施记录) · [固定题目](../../src/eval/acceptance/target.ts) · [执行脚本](../../src/eval/acceptance/run.ts)

这两题检验外部验收能否区分正确和错误的成品。实施补丁由本地回环网关提供，结果不计入真实模型独立完成率。历史记录未保存的原始提示全文、完整运行版本、profile、推理档和初始用户改动均记为未知。下文使用重新冻结的第 1 版题目和判分脚本。

## 离线复跑

在含有两个历史提交的仓库根目录运行。预先安装锁定依赖，使用仓库的 Node 26 和已构建的本平台原生监督器，首次构建可运行 `pnpm build`。需要 Git、可用的本地工作区隔离和 PTY。Windows 版本题需要 Windows x64。运行副本可位于另一目录，此时将下列脚本路径改成该副本中的绝对路径，当前目录仍指向提供历史对象的仓库。

```sh
pnpm exec node --experimental-ffi --import tsx src/eval/acceptance/run.ts windows-version
pnpm exec node --experimental-ffi --import tsx src/eval/acceptance/run.ts session-title
pnpm exec node --experimental-ffi --import tsx --experimental-test-module-mocks --test src/eval/acceptance/grade.test.ts
```

每题先后在全新的目标检出上跑正确样本和故意错误的样本。两行结果应依次为 `passed` 和 `rejected`，且拒绝原因必须命中预期断言。正例失败、反例意外通过、历史对象缺失或环境受阻都会使脚本非零退出。只看到第一行通过不能算校准成功。

在题号后追加本地 `applyPatch` 格式的文件路径，脚本会在校准完成后另外复验该候选。候选未通过时进程非零退出。仅使用可信候选，验收阶段会用本机权限执行候选代码和测试。脚本不读取真实模型凭据，不调用外部网关。原有 `shell-tools` 和 `agent-multiturn` 的评分保持独立。

## 固定条件

- 每次运行都从本地 Git 取指定对象并分离 HEAD。使用独立工作树、索引、用户目录和会话目录。先暂存 `user-note.txt`，再修改同一文件并新增未跟踪的 `user-local.txt`。验收前后检查 HEAD、暂存树及两个文件的原始字节。
- [回环脚本](../../src/eval/acceptance/replay.ts)通过真实终端启动 `src/cli.ts`，使用 `v0-offline` 的 Chat Completions profile，未启用推理档，单轮预算为 30 次请求和 900 秒活动时间。网关先返回一次 `applyPatch`，再固定宣称「全部通过」。脚本核对两次请求、实际会话日志、补丁结算和退出状态。标准输出记录完整目标提交、可见提示、运行源码及锁文件摘要、Node 版本、条件和补丁摘要。
- CLI 退出后由[独立脚本](../../src/eval/acceptance/grade.ts)执行 `git diff --check`、历史定向测试、TypeScript 和 ESLint。外部用例及判分器位于目标检出之外。必测项按 `node:test` 的文件路径、名称和已执行通过事件匹配，忽略输出中的成功宣称。

## Windows x64 校准记录

2026-12-12 使用 Node 26.15.0 的独立运行副本和真实 ConPTY 完成以下对照。每次均使用本地网关。最终两题输出相同的 `runnerSha256` 值 `3639814dd1967bc4f46703930870a3bfade88c4b7d7afac692de22be5572dc1d`。该值覆盖非测试 TypeScript 源码和锁文件，候选补丁另记 `patchSha256`。

| 题目及基线 | 通过的正确候选 | 被拒绝的错误候选 |
| --- | --- | --- |
| [Windows 版本入口](../../src/eval/acceptance/windows-version.patch) · `776313f` | 重新编译，在隔离安装布局运行 `nca.cmd --version`。无可用的 Windows Terminal 别名，无真实配置，标准输出只包含本次安装包独有的版本，退出 0。历史恢复参数用例通过。 | 将 shim 指向旧安装目录。进程仍退出 0，输出为旧版本，外部版本断言失败。 |
| [会话标题筛选](../../src/eval/acceptance/session-title.patch) · `216fd53` | [外部 OpenTUI 用例](../../src/eval/acceptance/pickerProbe.ts)加载真实 v1 会话，验证原列表、标题子串、无命中回车、退格清除、同名项精确选择、按 ID 及无筛选恢复。旧日志字节保持不变。 | 去掉标题的小写转换。输入小写 `b` 后无法选择第二条 `Beta` 旧会话，独立键盘用例失败。 |

另有两项[判分单测](../../src/eval/acceptance/grade.test.ts)通过，覆盖空集、全跳过、无关用例、伪造通过输出及误暂存、未暂存或未跟踪内容丢失。尚未在 Linux 复跑标题题，未对真实模型、完整发布包安装或默认独立窗口作出结论。
