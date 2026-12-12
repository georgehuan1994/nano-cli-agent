# 04 · 工作流、Skill 与扩展

Claude Code 把「本次任务该怎么做」「什么行为算完成」「谁负责独立复查」拆成可以单独选择和验证的工作流。对 Nano 最直接的价值是把已有的项目约定、执行收据和审阅视图接入几个针对真实任务的入口。子代理、插件市场和远端协作只在对应任务反复出现后才有明确的收益。

本章的 `src/…:行号` 指本地 Claude Code 2.1.88 提取快照 `2ca5dda`，Nano 路径另行标明。可见源码、注册入口、运行时开启、依赖齐全和实测效果分别是不同的证据。快照的内部模块和部分 Markdown 资产缺失，重建流程会替换 Bun 功能开关。以下发现来自静态阅读。出处见快照 `README_CN.md:54`、`QUICKSTART.md:47`。

## 1. Skill 怎样进入模型上下文

| 阶段 | Claude Code 的实现与取舍 |
| --- | --- |
| 发现 | 本地 `SKILL.md` 支持受管理、用户、项目和显式附加目录来源，也兼容旧 `commands`。本地发现会读取并解析文件，供模型初次选择的主要是名称、描述和适用时机。目录归属、来源开关、路径条件和同名去重让规则能覆盖单个模块，同时提高诊断成本。 `src/skills/loadSkillsDir.ts:188`、`:407`、`:645`、`:718`、`:771` |
| 告知 | 模型可调用目录排除 `disableModelInvocation` 和非 Skill 类型的本地 UI 命令。会话按 Agent 记录已告知的名称，之后只追加新项。目录预算默认约占模型上下文的 1%，空间紧时优先保留内置 Skill 的描述，其他条目可退化为仅名字。 `src/commands.ts:563`、`src/utils/attachments.ts:2603`、`src/tools/SkillTool/prompt.ts:21` |
| 按路径扩展 | 读、写、编辑工具可以发现目标文件祖先目录里的 Skill。条件 Skill 在路径匹配时转为可选项，目录就近规则和全局命令表同名去重须一并看待。文件接触触发候选发现，模型或用户仍通过调用载入 Skill 正文。 `src/tools/FileReadTool/FileReadTool.ts:579`、`src/tools/FileWriteTool/FileWriteTool.ts:234`、`src/tools/FileEditTool/FileEditTool.ts:408`、`src/skills/loadSkillsDir.ts:854`、`:919`、`:986`、`src/commands.ts:477` |
| 调用 | 用户 slash 命令和模型 `Skill` 工具汇入共享的提示生成路径。内联执行把参数展开后的正文放入模型消息，`context: fork` 可用独立子会话。内置 Skill 还可在首次调用时展开随包资源。前置元数据可以影响模型、推理档位、工具及 Hook。 `src/utils/processUserInput/processSlashCommand.tsx:817`、`:869`、`src/tools/SkillTool/SkillTool.ts:614`、`:737`、`src/skills/bundledSkills.ts:53` |
| 延续 | 压缩保留本 Agent 已调用的 Skill，而恢复逻辑从附件重建调用状态。正文优先保留最近条目，按单项和总预算截断片段，附上源路径。长文件后段的关键步骤可能丢失。 `src/services/compact/compact.ts:129`、`:1489`、`src/utils/conversationRecovery.ts:376` |

**Nano 的可用边界。** 按 M4 先交付 `verify-change`、`nca-self-dev` 和明确调用，展示来源与本次使用的版本。说明性规则留在 `AGENTS.md`，有明确输入、步骤和成果的工作流写成 Skill，必须执行的检查由运行时或测试提供证据。保存足够小的步骤和不可变原文引用，使压缩与重启能继续同一个流程。Claude Code 内联 Skill 可将 `allowedTools` 合并到命令权限规则。Nano 首版把项目 Skill 的工具声明用作范围约束，实际授权继续由 `ExecutionSession` 决定。出处见 Claude Code `src/tools/SkillTool/SkillTool.ts:775`，Nano [M4 路线图](../nca-coding-agent-implementation-plan.md#m4--复用工作流增加输入与个性化)与 `src/agent/execution/session.ts:283`。

### 内置 Skill 审计

| 注册入口 | 能力与源码证据 |
| --- | --- |
| `simplify` | 当前 diff 优先，分派给复用、可维护性、效率三个审查视角，由主 Agent 核验并修复。完整 diff 发给三个 Agent 提高成本，复用建议也可能忽略项目惯例。 `src/skills/bundled/simplify.ts:4` |
| `verify` | 启动注册可见，定义预期挂载 Skill 正文与 CLI、服务端示例。三份 Markdown 资产缺失。验证子代理的可见提示是独立证据。 `src/skills/bundled/verify.ts:12`、`src/skills/bundled/verifyContent.ts:4`、`README_CN.md:143` |
| `skillify` | 由用户显式发起，从成功会话与用户纠正提取可复用步骤、输入、逐步成功条件和人工检查点，先预览内容再确认保存。 `src/skills/bundled/skillify.ts:22`、`:90`、`:150`、`:164` |
| `remember` | 审查已有记忆，区分持久团队规则、个人偏好、临时观察和过期条目。正确归属比增加记忆数量更能控制噪声。 `src/skills/bundled/remember.ts:9` |
| `debug`、`stuck` | 前者面向 Claude Code 本身的诊断，用户显式调用。后者仅为内部用户注册，检查另一会话的进程与日志，并在有异常时整理诊断报告。它们体现诊断可以有专门入口。 `src/skills/bundled/debug.ts:12`、`src/skills/bundled/stuck.ts:5`、`:61` |
| `update-config`、`keybindings-help` | 配置修改手册与按源数据生成的快捷键参考。后者标为 `userInvocable: false`，仍可供模型使用。说明帮助型 Skill 可用实际定义减少过期文档。 `src/skills/bundled/updateConfig.ts:447`、`src/skills/bundled/keybindings.ts:293` |
| `lorem-ipsum` | 演示和占位内容生成。注册与样例可见，可用来理解规模更大的 Skill 工件与实际编码质量的关系有限。 `src/skills/bundled/loremIpsum.ts:238` |
| `batch` | 显式发起的批处理配方，用规划阶段切分可独立验收的工作，再把需求、边界和验收逐项交给隔离任务。并发放大验证和合并成本。 `src/skills/bundled/batch.ts:9`、`:52`、`:100` |
| `claude-in-chrome` | 仅当浏览器集成可用时注册，给模型提供浏览器能力的使用说明。 `src/skills/bundled/index.ts:70`、`src/skills/bundled/claudeInChrome.ts:17` |
| `loop`、`schedule` | 源码可见，分别受 `AGENT_TRIGGERS`、`AGENT_TRIGGERS_REMOTE` 等条件控制，计划任务与远端调度的外部依赖需要额外验证。 `src/skills/bundled/index.ts:47`、`src/skills/bundled/loop.ts:75`、`src/skills/bundled/scheduleRemoteAgents.ts:325` |
| `claude-api` | 受 `BUILDING_CLAUDE_APPS` 控制，配方和资源索引可见，引用多份快照中缺失的 Markdown。 `src/skills/bundled/index.ts:64`、`src/skills/bundled/claudeApi.ts:181`、`src/skills/bundled/claudeApiContent.ts:4`、`README_CN.md:143` |
| `dream`、`hunter`、`run-skill-generator` | 本地只能定位门控注册引用，相关模块未收录。不能由名称推导其交付过程。 `src/skills/bundled/index.ts:35`、`:41`、`:73` |

**让流程随使用改进。** 除了 `/skillify`，快照还有一个独立实现。它对已激活的项目 Skill，从近期用户消息识别值得长期保留的纠正，给出结构化建议，用户同意后再重写。注册要求编译和运行时门控，REPL 确认界面在本快照还受内部构建条件限制。Nano 可以先从重复出现的失败或人工接管中整理一条人工可审的 Skill diff，同时增补一个回归场景。出处见 `src/utils/hooks/skillImprovement.ts:68`、`:175`、`:189`、`src/hooks/useSkillImprovementSurvey.ts:49`、`src/screens/REPL.tsx:4899`。

## 2. Slash 命令怎样组织协作

注册表把 `local`、`local-jsx` 与 `prompt` 分开。本地命令可以开面板或读应用状态，提示型命令构造本次模型输入，两者均从同一个 slash 分发入口进入。注册表再合并内置 Skill、用户和项目 Skill、插件命令及门控工作流。可见性、加载方式、非交互支持与实际执行权限分别处理。出处见 `src/types/command.ts:25`、`:205`、`src/commands.ts:449`、`:477`、`src/utils/processUserInput/processUserInput.ts:502`、`src/utils/processUserInput/processSlashCommand.tsx:309`。

- **计划是可编辑的交付物。** `/plan` 先切到规划权限。已有计划时可以显示其内容与保存路径，`/plan open` 可调用外部编辑器，审批界面也允许附加反馈。适合 Nano 借鉴为可编辑计划和差异预览，与已有「批准某一版本」联动。验收应覆盖外部编辑后版本更新、再次批准、恢复后的工作树确认，以及依原需求验收。出处见 Claude Code `src/commands/plan/plan.tsx:63`、`:89`、`src/components/permissions/ExitPlanModePermissionRequest/ExitPlanModePermissionRequest.tsx:132`、`:454`，Nano `src/agent/sessions/runtime.ts:314`。
- **旁路问答减少主线程干扰。** `/btw` 用父会话上下文回答一个追问，执行最多一轮，拒绝工具，并关闭新前缀缓存写入。弹层可关闭，答案不作为主任务后续历史。这样用户可以确认某个概念或当前处置意图，主任务仍按原上下文推进。方案价值取决于用户是否常因问一句解释而中断执行。实现中的缓存形状依赖供应商协议。出处见 `src/commands/btw/btw.tsx:78`、`src/utils/sideQuestion.ts:50`、`src/utils/forkedAgent.ts:465`。
- **初始化和复盘针对团队反复踩的坑。** `/init` 的 `NEW_INIT` 分支先读已有构建、CI 和团队说明，再问源码无法回答的问题，将结果组织为项目规则、可复用配方或检查。默认分支任务更简单。懒加载的 `/insights` 从会话生成结构化目标、结果及摩擦摘要，并按类汇总，模型判断需要与执行记录核对。Nano 可先用既有本地评估报告统计重述、重复搜索、手工补跑和接管，再决定哪一段值得写成 Skill。出处见 `src/commands/init.ts:25`、`:60`、`:230`、`src/commands.ts:188`、`src/commands/insights.ts:430`、`:1001`、`:1145`。
- **输出风格也可能改变实现方式。** Claude Code 的 Explanatory 和 Learning 模式保留默认编码指令，后者会在设计选择处要求用户参与小段实现。自定义风格是否保留默认编码任务段落由 `keepCodingInstructions` 决定。Nano 可以把终端显示密度和回答语言作为纯呈现偏好，将改变验证要求或参与方式的选项另行测试。出处见 `src/constants/outputStyles.ts:43`、`src/outputStyles/loadOutputStylesDir.ts:53`、`src/constants/prompts.ts:561`。

### `src/commands` 的目录覆盖

快照包含 **86 个直接命令子目录**。下表按用户入口归组，使用目录名。可见实现表示能定位描述符和源码，实际可用仍取决于依赖、环境、帐号及功能开关。

| 分组 | 目录 | 审计结果 |
| --- | --- | --- |
| 会话和问题流 | `branch`、`btw`、`clear`、`compact`、`context`、`copy`、`exit`、`export`、`rename`、`resume`、`rewind`、`session`、`tasks` | 有源码。 `session` 仅远端模式，`context` 有交互和非交互实现。 `src/commands.ts:258`、`:298`、`src/commands/session/index.ts:9`、`src/commands/context/index.ts:4` |
| 规划、交付和代码阅读 | `add-dir`、`agents`、`diff`、`files`、`plan`、`pr_comments`、`review`、`skills` | 有可见入口。`files` 只在内部用户条件下启用。`pr_comments` 通过迁移包装器指向同名插件。 `review` 对应根级 `review.ts`，其直接子目录包含远端审查实现和门控。 `src/commands.ts:258`、`src/commands/files/index.ts:7`、`src/commands/pr_comments/index.ts:3`、`src/commands/review.ts:33` |
| 配置、权限和集成 | `chrome`、`config`、`desktop`、`hooks`、`ide`、`install-github-app`、`install-slack-app`、`keybindings`、`mcp`、`memory`、`mobile`、`output-style`、`permissions`、`plugin`、`privacy-settings`、`reload-plugins`、`sandbox-toggle` | 有源码，部分按交互模式、平台或设置启用。`output-style` 是隐藏入口，`sandbox-toggle` 公开名为 `sandbox`。 `src/commands.ts:258`、`:330`、`src/commands/desktop/index.ts:14`、`src/commands/output-style/index.ts:4`、`src/commands/sandbox-toggle/index.ts:6` |
| 模型、账户、诊断与帮助 | `color`、`cost`、`doctor`、`effort`、`extra-usage`、`fast`、`feedback`、`heapdump`、`help`、`login`、`logout`、`model`、`passes`、`rate-limit-options`、`release-notes`、`stats`、`status`、`stickers`、`tag`、`terminalSetup`、`theme`、`thinkback`、`thinkback-play`、`upgrade`、`usage`、`vim` | 有源码。`tag` 只为内部用户启用，`heapdump` 和 `rate-limit-options` 是隐藏入口。`thinkback` 两个目录由运行时门控，`terminalSetup` 的命令名是 `terminal-setup`。第三方模式另有登录入口过滤。 `src/commands.ts:270`、`:301`、`:336`、`src/commands/tag/index.ts:7`、`src/commands/heapdump/index.ts:7`、`src/commands/thinkback/index.ts:8`、`src/commands/thinkback-play/index.ts:7` |
| 远端和附加交互 | `bridge`、`remote-env`、`remote-setup`、`voice` | 有源码，按编译开关、帐号或模式显露。`bridge` 对应 `remote-control`，`remote-setup` 对应 `web-setup`。`remote-env` 在常规表中注册但另有运行时检查。 `src/commands.ts:73`、`:91`、`:292`、`src/commands/bridge/index.ts:6`、`src/commands/remote-setup/index.ts:6`、`src/commands/remote-env/index.ts:6`、`src/commands/voice/index.ts:8` |
| 还原占位 | `ant-trace`、`autofix-pr`、`backfill-sessions`、`break-cache`、`bughunter`、`ctx_viz`、`debug-tool-call`、`env`、`good-claude`、`issue`、`mock-limits`、`oauth-refresh`、`onboarding`、`perf-issue`、`reset-limits`、`share`、`summary`、`teleport` | 18 个目录仅见禁用且隐藏的 `index.js` 占位。 `src/commands.ts:224`、`src/commands/ant-trace/index.js:1`、`src/commands/reset-limits/index.js:1` |

根级文件还包含 `init`、`insights`、`statusline`、`advisor` 和 `review` 等直接入口，`install.tsx` 对应 CLI 分发中的安装路径。内部表中有真实提示型命令，如 `commit`、`commit-push-pr`、`init-verifiers`，不能与同表中 18 个占位目录混算。另有 `brief`、`ultraplan` 等门控命令，后者引用未收录的提示资源。插件迁移包装器仍可提供兼容提示，安全审查配方不属于本章的编码质量范围。出处见 `src/commands.ts:62`、`:188`、`:224`、`:258`、`src/commands/ultraplan.tsx:46`、`src/commands/createMovedToPluginCommand.ts:22`、`src/commands/security-review.ts:198`。

## 3. 子代理的分工与独立复查

| 设计 | 对代码质量的作用与成本 |
| --- | --- |
| 按任务定义角色 | 代理定义可来自内置、文件配置和插件，带用途、可用工具、模型、权限或隔离元数据。Explore 要求调用方指定探索深度。Plan 提示先定位可复用部件，并说明如何验证。两者内置版本背后的注册和实验门控会影响可见性。 `src/tools/AgentTool/loadAgentsDir.ts:541`、`src/tools/AgentTool/builtInAgents.ts:13`、`src/tools/AgentTool/built-in/exploreAgent.ts:45`、`src/tools/AgentTool/built-in/planAgent.ts:41` |
| 从不同上下文审查 | 独立子会话可只接收目标、diff 和验收依据，有机会避免继承实现者的假设。另一条实验路径会 fork 父上下文，尽量保留模型、工具和前缀缓存，代价是审查也继承父会话偏见。具体要区分独立上下文与缓存复用两种目标。 `src/tools/AgentTool/prompt.ts:135`、`src/tools/AgentTool/forkSubagent.ts:32`、`:107`、`src/utils/forkedAgent.ts:48` |
| 让验证者交出可复验事实 | 验证子代理提示要求从原始需求出发，按 CLI、服务、库等类型选真实入口，附运行命令、输出和边界检查，给出 PASS、FAIL 或 PARTIAL。提示禁止改项目文件，允许临时验证材料。定义有编译及运行时门控。验证可以需要运行测试和服务器，权限面比纯只读审查大。 `src/tools/AgentTool/built-in/verificationAgent.ts:30`、`:71`、`:81`、`:134`、`src/tools/AgentTool/builtInAgents.ts:64` |
| 追踪进度和恢复 | 委派可有独立 Agent 标识、转录与恢复，工作树隔离可纳入写任务。进度摘要服务从子任务转录生成短说明，而审阅需要引用真实变更和结果。短摘要额外消耗调用，且无法替代结算证据。 `src/utils/agentContext.ts:91`、`src/tools/AgentTool/runAgent.ts:266`、`src/tools/AgentTool/resumeAgent.ts:1`、`src/services/AgentSummary/agentSummary.ts:46` |

`src/assistant` 的可见部分只有远端会话事件分页，`useAssistantHistory` 使用最新页和向前翻页接口。KAIROS 的主要入口和门控模块由 `main.tsx` 条件引用而缺失。远端历史界面和本地 AgentTool 的质量机制应各用自己的证据。出处见 `src/assistant/sessionHistory.ts:31`、`:73`、`src/hooks/useAssistantHistory.ts:67`、`src/main.tsx:80`。

Nano 可先让主 Agent 使用三类审查视角，再按 M5 用单个独立审查者作对照。输入固定为原始需求、适用规则、相关 diff 和执行收据。每项发现应给出文件位置、缺陷条件及复核方法，经主 Agent 或用户核实后进入修改。独立验证需要启动程序时，将验证预设与只读审查分开授权。出处见 Nano [M5 路线图](../nca-coding-agent-implementation-plan.md#m5--先验收单个只读子代理)和 `src/agent/sessions/review.ts:7`。

## 4. 插件、MCP、LSP 与 Hook 提供的反馈

| 扩展面 | 本地可见的生命周期 | Nano 的取舍 |
| --- | --- | --- |
| 插件 | `src/plugins` 有内置插件注册机制，随包入口当时是空注册。外部插件可合成命令、Skill、代理、输出风格、Hook、MCP、LSP。加载层解析清单、来源与版本化缓存。服务层给 CLI 和 UI 提供安装、启用、更新操作，刷新时重建相应登记。 `src/plugins/bundled/index.ts:20`、`src/plugins/builtinPlugins.ts:57`、`src/utils/plugins/pluginLoader.ts:1147`、`:1348`、`:3096`、`src/services/plugins/pluginOperations.ts:321`、`src/services/plugins/PluginInstallationManager.ts:60`、`src/utils/plugins/refresh.ts:72` | 先围绕可信本地配方建立来源、版本与启用状态。每增加一类插件能力都需要考虑诊断、缓存失效和同名冲突。 |
| MCP | 配置层组合多来源服务器设置并应用策略，连接层发现工具、资源及 prompts。UI 合并状态和重连通知。Skill 适配桥 `mcpSkillBuilders.ts` 可见，`MCP_SKILLS` 下引用的 `mcpSkills` 模块缺失，不能据此确认完整的远端 Skill 路径。 `src/services/mcp/config.ts:536`、`:1071`、`src/services/mcp/client.ts:595`、`:1743`、`:2033`、`src/services/mcp/useManageMCPConnections.ts:135`、`:149`、`src/skills/mcpSkillBuilders.ts:7`、`src/commands.ts:548` | 外部上下文能补足项目契约和团队知识，但远端连接和权限出错的成本高。优先验证一个只读数据源的实际采用率和任务耗时。 |
| LSP | 写入和编辑后向语言服务器发送内容变更与保存通知。异步诊断被按文件 URI 和诊断内容去重，再转成后续请求附件。独立反馈可以及时暴露类型和符号错误，事件时序和文件版本会影响解读。 `src/tools/FileEditTool/FileEditTool.ts:493`、`src/tools/FileWriteTool/FileWriteTool.ts:307`、`src/services/lsp/passiveFeedback.ts:119`、`src/services/lsp/LSPDiagnosticRegistry.ts:127`、`src/utils/attachments.ts:2896` | 先在现有补丁和审阅结果里试项目已有的定向 lint 或类型检查。在 IDE 联动能提供及时、对应当前内容的诊断时接入被动反馈。 |
| Hook | 生命周期事件可获得工具执行和停止阶段的证据，配置快照与会话 Hook 分别管理。停止 Hook 可附带阻断原因给模型继续处理。提示与 Agent Hook 有结构化判定，Agent Hook 还包含超时、轮数和递归控制。插件也能注册 Hook，读取第三方配置会扩大运行时信任面。 `src/utils/hooks/hooksConfigSnapshot.ts:95`、`src/utils/hooks/sessionHooks.ts:68`、`src/services/tools/toolHooks.ts:1`、`src/query/stopHooks.ts:180`、`:253`、`src/utils/hooks/execPromptHook.ts:21`、`src/utils/hooks/execAgentHook.ts:75`、`:156`、`src/utils/plugins/loadPluginHooks.ts:91` | 先交付显式启用的验证预设，复用执行授权和预算。失败诊断可反馈给模型做有界修复，用户仍能核对证据。侧重验证常规代码改动，扩展执行由实际复用需求决定。 |

插件组件各有装配边界。命令及 Skill 走 Markdown 加载器，代理有自己的定义与缓存，输出风格更新影响提示，MCP 和 LSP 有各自配置与生命周期。插件刷新需要重建具体组件，不能只改一个 enabled 标记。插件源码可用于识别边界，延迟加载保住启动时间，出错时也要能定位到扩展及来源。出处见 `src/utils/plugins/loadPluginCommands.ts:414`、`:840`、`src/utils/plugins/loadPluginAgents.ts:231`、`src/utils/plugins/loadPluginOutputStyles.ts:87`、`src/utils/plugins/mcpPluginIntegration.ts:131`、`src/utils/plugins/lspPluginIntegration.ts:57`、`src/utils/plugins/refresh.ts:72`。

## 5. 建议做三个受控试验

1. **验证配方。** 用现有 `verify-change` 计划，把需求逐项映射到命令或行为、退出码和结果。覆盖一个现有测试无法发现的回归，记录公开入口和至少一个有意义的边界。外部依赖缺失时呈现已验证项及阻塞点。以虚假通过、首轮独立完成、人工补跑和净耗时衡量收益。源码契约参见 `src/tools/AgentTool/built-in/verificationAgent.ts:81`，执行收据复用 Nano `src/agent/sessions/review.ts:174`。
2. **低成本审查。** 先把复用、职责边界、效率三类审查标准放在一个显式工作流，要求对照实际 diff 和项目规则。以同一改动比较实现者自查与单个独立审查者，记录有效新发现、误报、扩大改动范围的次数和成本。能稳定找出真实问题后，再用相同题组评估多审查者。源码对照 `src/skills/bundled/simplify.ts:9`。
3. **沉淀失败原因。** 从已有自开发夹具选一条会反复重述或代跑验证的任务，先复现，再把纠正整理进 `nca-self-dev`。用另一检出和恢复场景验证流程是否仍能识别前置条件及成功收据。相同任务固定模型配置、预算、工作树和外部验收，将完成率与维护性分开记录。源码对照 `src/skills/bundled/skillify.ts:90`，基线见 Nano [M0 自开发记录](../nca-m0-baseline.md)。
