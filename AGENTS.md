# Agent 指南

本指南适用于整个仓库。新增或修改代码时遵循这些规则，不为补齐历史注释扩大改动范围。

## 注释与 JSDoc

- 函数必须在定义前写 JSDoc，包括普通函数、方法、箭头函数、React 组件和回调。不要用普通 `//` 注释替代函数的 JSDoc。
- 注释以中文说明含义，保留 API、token、React 等英文术语和代码标识符。没有对应英文术语时不必硬凑。所有代码注释都不使用中文句号 `。`，较长说明可分行。
- 无参数函数使用单行 JSDoc，例如 `/** 运行交互式界面 */`。
- 有参数函数使用多行 JSDoc，首行说明职责，逐个用 `@param` 解释参数用途。返回值或抛错行为需要说明时，补充 `@returns` 或 `@throws`。
- 传给 `test`、`mock.method` 或数组方法等 API 的回调，优先使用带 JSDoc 的命名函数，再传入函数引用。将 JSDoc 放在函数声明正上方，不要夹在调用参数列表里。
- `interface`、对象类型 `type`、React props 等结构的每个字段，在声明上一行写 `/** ... */` 单行注释，包括可选和只读字段。说明含义、单位或约束，不复述字段名或类型。
- 函数体中，在关键分支、非显然的执行顺序、错误回退或资源清理等关键位置，用 `//` 说明原因或需要维持的条件。自明的赋值和调用不逐行加注释。

有参数函数的 JSDoc 写法可参考 [src/cli.ts](src/cli.ts)：

```ts
/**
 * 运行评估套件
 * @param args 命令行参数
 */
```

字段注释示例：

```ts
interface IModelConfig {
	/** OpenAI API 网关地址 */
	readonly baseURL: string;
	/** 模型名称 */
	readonly modelName: string;
}
```

## 单元测试

- 沿用 `node:test` 和 `node:assert/strict`，测试放在对应的 `*.test.ts` 文件中。
- `describe`、`test` 和 `it` 的描述必须中英混排。用中文写清触发条件和预期结果，英文保留被测 API、术语或值。例如 `readOpenAIConfig 未配置推理强度时返回 medium`、`Chat Completions 请求携带配置的推理强度`。
- 按行为覆盖正常路径和有意义的边界或错误路径。用 mock 或本地临时资源隔离网络、模型和文件副作用；单测不依赖真实 API Key。

## 项目约定

- 保持现有职责边界：`src/cli.ts` 负责入口和命令分发，`src/agent/` 负责 Agent 运行逻辑，`src/ui/` 负责 OpenTUI 界面，`src/eval/` 负责评估。复用已有工具和类型，避免无关重构。
- 保留 TypeScript ESM 的相对导入 `.js` 扩展名和类型导入写法。函数返回类型、`const` 类型标注及格式按 [docs/eslint-rules.md](docs/eslint-rules.md) 执行。
- 辅助函数和命名回调要在首次使用前定义，不依赖函数提升绕过 `@typescript-eslint/no-use-before-define`。
- 新文件使用 UTF-8 和 LF，文件末尾保留一个换行符，不留额外空行。
- 不在源码、测试数据或日志中写入真实密钥。新增配置或改变 CLI 用法时，同步更新 [README.md](README.md) 和适用的配置示例。

## 数据格式与重构

- 后续重构默认只支持当前架构和数据格式。除非用户明确要求，不为旧会话、旧配置、旧评估数据或已移除的内部接口保留兼容分支、迁移器、别名和双写逻辑。
- 改变持久化结构时，统一更新读写入口、格式标识、测试夹具和文档。覆盖当前格式的正常恢复、损坏处理和不支持格式的拒绝路径。不得将旧记录推断成已执行或已通过的操作。
- 停止兼容不等于每次升级都清空用户数据。只在用户要求清理时处理指定范围，保留有效配置、凭据和项目文件。当前支持的模型协议、平台差异与同一格式内的断点恢复仍需验证。

## 验证改动

- 优先运行受影响的单测，例如 `node --import tsx --experimental-test-module-mocks --test src/agent/config.test.ts`。
- 改动 TypeScript 文件后，用 `pnpm exec eslint <文件路径> --max-warnings 0` 检查；如需自动修复缩进或换行，只对受影响的文件加 `--fix`。修复含 JSDoc 的代码后，确认注释仍在对应的定义前。
- 提交代码改动前运行 `pnpm test` 和 `pnpm check`；涉及 CLI 产物或构建配置时再运行 `pnpm build`。脚本以 [package.json](package.json) 为准。
- `pnpm eval` 和 `pnpm eval:lmnr` 是需要外部配置的评估入口，不替代单测。仅在任务需要且配置齐全时运行。

## Git 提交

- 仅在用户明确要求时创建提交。保留用户现有的 Git 作者身份，不修改 Git 配置。
- 用户要求“提交仓库中的改动”时，默认创建提交、推送独立分支并向默认分支创建 GitHub PR，完成后提供 PR 链接。不直接推送默认分支，也不擅自合并 PR。用户明确要求仅本地提交时，不推送或创建 PR。
- 提交消息遵循 [Conventional Commits](https://www.conventionalcommits.org/zh-hans/v1.0.0/)。标题写作 `type(scope): description`，`type` 按改动选择，例如 `feat`、`fix`、`docs`。`description` 使用中文描述改动内容，保留被测 API、术语或值的英文。
- Codex 参与改动时，在提交消息末尾加入下面的 `Co-authored-by` trailer。其他 Agent 参与时使用各自的共同署名。trailer 区块与标题或正文之间留一行空白，同一身份只列一次。

```text
docs(agent): 更新提交署名约定

Co-authored-by: Codex <noreply@openai.com>
```

- 使用 squash merge 时，在最终提交中保留实际参与者的共同署名。
