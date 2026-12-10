# AI 智能体基础（AI Agent Fundamentals）

## Intro to AI Agents

### 智能体与传统工作流的关键区别是什么？

传统工作流（workflow）由开发者预先设计，根据输入和条件沿已定义的路径执行。智能体（agent）的执行路径并不预先确定，而是由大型语言模型（large language model，LLM）在运行时根据上下文和工具结果决定下一步。

### 智能体循环的核心步骤是什么？

智能体循环（agent loop）通常包括以下步骤：

1. 接收任务。
2. 推理接下来该做什么。
3. 选择并执行工具。
4. 观察工具返回的结果。
5. 判断信息是否足以回答；如果不足，就继续循环。

### 为什么智能体不适合成功标准模糊的任务？

强化学习（reinforcement learning，RL）依赖明确的训练目标。类似地，运行时如果缺少清晰的目标或成功标准（success criteria），智能体就很难判断何时完成任务，可能继续调用工具或消耗更多词元（token）。

### 智能体常见的失败模式是什么？

一种常见的失败模式（failure mode）是：智能体执行了错误操作，却没有发现，并自信地报告任务已完成。这种偏差可能源于指令不清晰、上下文不足，或智能体自身的能力有限。

### 智能体不擅长哪些类型的任务？

- 需要在现场操作的任务，尽管机器人技术的发展正在改变这一点。
- 缺少人工监督的高风险决策。
- 高度依赖人类品味的创造性工作。
- 成功标准模糊的任务。
- 实时或对延迟敏感的操作。
- 高度依赖推理、上下文理解和常识，且难以编码的任务。

## Create an Agent with OpenAI SDK

### 什么是系统提示词？

系统提示词（system prompt）为 LLM 设定背景和行为，例如：“你是一个有用的 AI 系统。你提供清晰、准确且简洁的回答。”

### AI SDK 的提供商适配器有什么用途？

提供商适配器（provider adapter），如 `@ai-sdk/openai`，让开发者使用同一套 SDK 接口接入不同的模型提供商（如 OpenAI、Anthropic），不必为更换提供商重写调用代码。

### LLM 在最基本的层面上如何工作？

在最基本的层面上，LLM 接收文本输入并生成文本输出。复杂之处在于如何在此基础上构建能进行对话、执行任务并持续产出良好结果的智能体。

## What is Tool Calling?

### 为什么 LLM 难以回答关于近期事件的问题？

模型的训练数据只覆盖到知识截止日期（knowledge cutoff）。如果没有在上下文中提供更新的信息，也没有可用的外部工具，模型就无法可靠地回答关于之后发生的事件的问题。

### 什么是工具调用？

工具调用（tool calling）是 LLM 与外部世界交互的机制。模型可以要求系统执行函数、获取最新信息或访问外部资源。

### 工具定义包含哪些信息？

模型通过注册名、用途描述和输入 schema 选择工具并构造参数。应用可以在 AI SDK 中提供 `execute` 处理调用，也可以只声明工具，由其他组件执行，或像选择评估一样只观察模型的调用。schema 校验参数结构，是否允许执行由应用的策略和授权流程决定。 [AI SDK v5 工具调用](https://ai-sdk.dev/v5/docs/ai-sdk-core/tools-and-tool-calling)

### 当 LLM 决定使用工具时，系统如何处理？

LLM 不直接运行函数，而是返回一个工具调用请求，指定工具和参数。应用程序执行工具并将结果传回 LLM，模型再根据结果决定下一步。

### 编码智能体需要哪些类型的工具？

编码智能体（coding agent）通常需要能够读取、写入、更新和删除文件，搜索互联网，以及在终端中执行命令的工具。

## Understanding Evals

### 为什么需要评估？

评估（evaluation，简称 eval）能补足少量手动测试的局限，帮助发现智能体在生产环境中可能遇到的问题：

1. 非确定性（non-determinism）：相同的输入可能产生不同的输出。
2. 质量回归（quality regression）：模型、提示词或工具的变更可能悄悄降低性能。
3. 发布决策：可量化的指标能帮助判断是否可以发布变更。
4. 调试：评估结果能帮助定位智能体在哪一步做错了决定。

### 单轮评估与完整运行评估有什么区别？

单轮评估（single-turn eval）只检查一次交互，不要求智能体完成整个任务。完整运行评估（full-run eval）则覆盖从任务开始到结束的所有步骤和工具调用。两者的区别类似于单元测试（unit test）与端到端测试（end-to-end test，E2E）的区别。

### 为什么固定随机种子并将温度设为 0，LLM 仍可能给出不同的输出？

即使使用相同的随机种子（seed）和温度（temperature），并行计算、近似算法或底层推理实现的微小差异也可能使同一输入产生不同的输出。

### 传统代码测试与 AI 智能体评估有什么区别？

传统代码测试通常检查给定输入能否得到固定的预期结果。AI 智能体评估还必须考虑非确定性、上下文依赖和输出的多样性。除了功能是否正确，还要看智能体在不同情境下的鲁棒性（robustness）和一致性。

### 离线评估与在线评估有什么区别？

离线评估（offline eval）通常在本地或持续集成（continuous integration，CI）环境中，使用预先确定的数据集（dataset）运行。

在线评估（online eval）在生产环境中针对真实用户交互进行，例如收集用户对回答的赞同或反对反馈。在线评估通常成本更高，因此常对一小部分流量进行采样，以捕捉真实场景中的边缘情况。

### 哪些变量会影响智能体的评估结果？

在简单的工具循环中，可以调整五个主要变量：

1. 工具及其描述。
2. 工具输入参数的描述。
3. 系统提示词。
4. 对话历史（conversation history）。
5. 模型本身。

此外，还可以调整温度等超参数（hyperparameter）。引入子智能体（subagent）、思维链（chain of thought，CoT）或规划器与执行器模式（planner-executor pattern）后，可调变量会更多。

## Evals Telemetry with Laminar

[Laminar - Open-source observability for AI agents](https://laminar.sh/)

Laminar 为 AI 智能体提供实时可观测性（observability）。开发者可以在开发和生产环境中收集遥测数据（telemetry），追踪智能体的行为、工具调用和评估结果，并通过可视化分析定位性能瓶颈和失败模式。

### 评估数据集应包含哪三类合成用例？

构建合成数据（synthetic data）时，通常考虑以下三类用例：

1. 黄金用例（golden case）：智能体应按预期执行特定操作，有时也会要求操作顺序。
2. 次要用例（secondary case）：用户的提示不够理想，但智能体仍应能理解并处理，对具体执行路径的要求较低。
3. 负面用例（negative case）：智能体应拒绝处理，或避免为不当请求调用工具。

### 什么是爬山法？

爬山法（hill climbing）是一种迭代改进方法。在这里，可以从一次空运行开始建立基线（baseline），再将后续运行的分数与基线比较。如果分数提高，就保留改动；如果分数下降，就丢弃改动。重复这个过程，逐步提升表现。

### 评分器的作用是什么？

评分器（scorer）通过测试或断言，将实际输出与预期输出的匹配程度转化为定量分数。常见的取值范围是 0 到 1：0 表示完全不符合预期，1 表示完全符合预期。单个用例的分数可以汇总成整体分数。

### OpenTelemetry 在 LLM 应用中扮演什么角色？

OpenTelemetry（OTel）是一套开放的可观测性标准和工具。LLM 应用可以通过它采集标准化的遥测数据，供不同的可视化工具分析和追踪。

### 真实用户数据如何帮助改进评估数据集？

可以把真实用户查询归入黄金、次要和负面用例，补充数据集尚未覆盖的场景。反复出现的请求也能帮助识别智能体应该支持的新功能。

### 在 OpenTelemetry 中，追踪器的作用是什么？

追踪器（tracer）创建跨度（span）。每个跨度记录一次操作的起止时间及元数据（metadata），多个相关跨度组成一条追踪记录（trace）。开发者可以据此查看请求如何在系统中流转，并定位性能瓶颈。

### 在线评估器与离线评估器有什么区别？

在线评估器（online evaluator）通常对生产环境中的真实用户交互进行评估，以发现真实场景中的边缘情况。离线评估器（offline evaluator）则通常在本地或 CI 环境中，对预先收集的数据进行评估。

## Single-Turn Eval Executor

### 执行器的作用是什么？

执行器（executor）接收一条评估数据，使用指定的提示词、系统提示词和工具运行它，并返回实际输出。单轮执行器（single-turn executor）只运行一次交互；多轮执行器（multi-turn executor）则运行包含多次循环的完整智能体任务。

### 为什么可以在不执行工具的情况下评估工具选择？

工具选择（tool selection）评估关注模型能否根据描述选对工具，而不是工具实现是否正确。不执行工具可以省去文件系统操作等开销，也可以在工具实现前编写评估，类似于测试驱动开发（test-driven development，TDD）。工具本身的功能可以用单元测试验证。

### AI SDK 的 `messages` 数组如何表示对话？

`messages` 是一个有序数组，每条消息包含角色（`role`）和内容（`content`）。例如，可以通过 `user`、`assistant` 和 `tool` 消息构造所需的对话历史。在单轮评估中，通常把本轮待处理的 `user` 消息放在末尾，让模型基于前面的上下文作答。

### 传递提示词与传递消息有什么区别？

提示词（`prompt`）是单次交互的字符串输入。消息数组（`messages`）则可以传入多条带角色的消息，描述先前的对话上下文，便于在评估中复现特定的对话状态。

## Evaluators

### 本项目如何评估工具选择？

[scoreSelection](../src/eval/single/scoring.ts) 按用例类别评分：

- `golden`：要求选中所有期望工具，多选不扣分。
- `negative`：选到任意一个禁用工具就得 0 分，否则得 1 分。
- `secondary`：使用标准 F1 分数，同时惩罚多选和漏选。

套件输出的平均分是所有用例分数的算术平均，不是整体 F1 分数。

### F1 分数是什么？为什么可以直接按工具个数计算？

F1 分数（F1 score）的取值范围是 0 到 1。它是精确率（precision）与召回率（recall）的调和平均（harmonic mean）。设 $S$ 为选中的工具集合，$E$ 为期望的工具集合：

- 精确率 $P = |S \cap E| / |S|$，表示选中的工具有多少是对的。
- 召回率 $R = |S \cap E| / |E|$，表示期望的工具有多少被选中。

当精确率和召回率均有定义，且 $P + R > 0$ 时，可以用集合大小改写 F1 公式：

$$
F_1 = \frac{2PR}{P+R} = \frac{2|S \cap E|}{|S| + |E|}
$$

例如，期望选 `{A, B}`，实际选了 `{A, B, C}`。精确率是 $2/3$，召回率是 $1$，因此 $F_1 = 0.8$。本项目中，计算 F1 的用例都有非空的期望工具集合。未选中任何正确工具时（包括一个工具都没选），公式右侧的集合写法仍可计算，结果为 0。

### 评估器的主要作用是什么？

评估器（evaluator）检查实际输出是否符合预期，并根据匹配程度给出分数。它相当于把定性的判断转化为可比较的数值。

### 为什么单轮工具调用比多轮输出更容易评估？

单轮评估只涉及一次工具选择，可以直接比较实际选中的工具与预期工具。多轮评估还要考虑上下文的累积：前一轮的输出会改变后一轮的输入，使结果更依赖执行过程和状态。

### 评估框架包含哪三个核心组件？

1. 数据集：提供输入数据和对应的期望输出。
2. 执行器：运行评估用例，生成实际输出。
3. 评估器：比较实际输出与期望输出，给出分数。

### 为什么将某些用例标记为次要用例？这如何影响评分？

次要用例代表智能体需要兼顾、但并非主要目标的场景。可以将这类用例单独统计，或在评分方案中将其作为加分项，避免边缘场景的失败影响对核心功能的判断。本项目的 `secondary` 用例则按前文的 F1 规则计分，并计入套件平均分。

### 标准评估与模拟有什么区别？

标准评估使用预先定义的输入、期望结果和评分函数。模拟（simulation）则让智能体在接近真实的环境中完成任务，例如在具有文件系统访问权限的沙箱（sandbox）中操作，再检查环境状态以判断任务是否完成。模拟更贴近实际使用，但在涉及第三方 API 或速率限制（rate limit）时更难实现。

### 应该为智能体评估预留多少开发时间？

一种经验建议是，将至少 40% 的开发时间用于评估，再用约 30% 的时间根据评估结果改进智能体。具体比例因项目而异；重点是给评估和迭代留出足够的时间，而不是只验证原型能否运行。

### 在评估中发现问题后，尝试提升智能体性能时，通常采用的第一步是什么？

通常的第一步是分析评估结果，找出具体的失败用例和错误模式。通过定位问题发生的场景和原因，开发者可以有针对性地调整提示词、系统提示词、工具实现或模型配置，从而逐步提升智能体的性能。

提示工程通常是尝试提升智能体性能时最先使用的工具。这涉及调整系统提示、工具描述或输入描述。如果仅靠提示工程已达到上限且不再足够，那么你就需要更改架构要素，例如模型、推理方法或其他结构性组件。

## The Agent Loop

### 什么时候需要智能体循环？

单次 LLM 调用只生成一次结果。工作流可以包含多次模型调用和工具操作，但下一步由开发者预先定义的规则决定。智能体循环（agent loop）适合那些要看到执行结果才能决定下一步的任务。例如，修改端口前需要读取配置；如果预期的文件不存在，智能体可以改为搜索，而不必事先知道完整的操作路径。

自主程度（agency）并非非有即无：应用可以只允许模型调用一次工具，也可以允许它在预算内反复选择工具。即使限制了步数，具体调用什么、是否还要继续，仍然可以由模型决定。

### 一轮智能体循环如何处理工具调用？

1. 将系统提示词、对话历史、本次用户消息和可用工具交给模型。
2. 把模型生成的 `assistant` 消息加入历史。如果消息包含工具调用请求，由应用程序执行工具，模型本身不直接执行。
3. 把执行结果作为 `tool` 消息追加到发起调用的 `assistant` 消息之后，用 `toolCallId` 对应具体调用。同一步即使多次调用同一个工具，每份结果也能找到对应的请求。
4. 如果还能继续，把更新后的历史交给模型。模型看到结果后，可以调用其他工具，也可以直接给出答复。

如果漏掉工具结果，模型就无法知道操作是否成功。对于可以恢复的工具错误，也应把失败原因作为工具结果传回，让模型能据此调整下一步。

一次用户提问可以触发多次模型请求。例如，先定位历史记录，再读取两页日志，最后给出答复。每一步的工具调用和结果都按顺序加入本轮历史；整轮成功后，这些消息连同最终答复一起保存在会话里。下一次用户追问时，Agent 就能利用上一轮的工具结果。

### 一次模型请求可以产生多少个工具调用？

一次模型请求可以返回文本和零个、一个或多个工具调用。流式传回的参数片段可用于展示进度，执行器收到完整参数并通过校验和授权后，才启动对应操作。应用用 `toolCallId` 把并行返回的结果与原调用配对。 [AI SDK v5 工具调用](https://ai-sdk.dev/v5/docs/ai-sdk-core/tools-and-tool-calling)

### 智能体循环什么时候停止？

模型给出最终答复且没有请求更多工具，是正常结束。AI SDK 的 `finishReason` 可以帮助区分原因：`stop` 表示正常停止，`tool-calls` 表示请求调用工具，`length` 表示达到生成长度上限，`content-filter` 表示触发内容过滤。循环退出不代表任务一定完成，尤其是在输出被截断或预算耗尽时。

用 `while (true)` 表达任务所需步数事先未知。实际运行应设置步数、词元（token）或运行时间上限，避免模型重复调用工具；连续失败时可提前停止，也应允许用户取消运行。

### 终止 agent 循环的有效停止原因有哪些？

智能体循环的有效停止原因包括：

1. 模型给出最终答复且没有请求更多工具（`finishReason` 为 `stop`）。
2. 达到预设的步数、token 或运行时间上限。
3. 用户主动取消运行。

其他原因如工具调用失败或内容过滤触发，通常不算作有效停止，而是异常终止。

### 流式输出如何让用户看到进度？

`streamText` 在生成过程中就会发出事件。应用可以收到一段 `text-delta` 就展示一段文本，不用等整次运行结束；也可以在工具调用和结果事件到达时更新进度。用回调把事件传给界面，运行逻辑就不必依赖 Ink 等界面框架。

## Multi-Turn Evals

多轮评估涉及智能体在多轮交互中完成任务。每一轮的输入可能依赖前一轮的输出，因此评估需要考虑上下文的累积效果。多轮评估通常用于测试智能体在复杂任务中的表现，例如需要连续调用工具、处理多步推理或维护对话状态的场景。

### 对于智能体而言，单轮评估与多轮评估的主要区别是什么？

单轮评估关注智能体在给定提示词时是否选择了正确的工具或工具集，以逐步方式评估决策。多轮评估则让智能体在带有消息历史和工具的情况下完全循环运行，然后基于整个执行过程而非单个步骤来评判最终输出。

### 多轮评估能检测出哪些单轮评估会遗漏的三个潜在问题？

多轮评估可以检测：

1. 智能体是否会陷入循环、反复调用同一个工具；
2. 智能体是否会在复杂任务上过早放弃；
3. 智能体是否不知道何时停止，并无限期地不断请求更多信息。

### 为什么使用 LLM 作为评判者来评估智能体输出，这种方法的两个局限性是什么？

使用 LLM 作为评判者，是因为要可靠地评估非结构化的人类语言输出，唯一的方法就是借助智能。

要么是人类领域专家，要么是另一个 LLM，使用 LLM 的两个局限性是：

1. 成本，因为用 LLM 评判者运行数千次评估在 token 和算力方面可能变得昂贵；
2. 博弈，即聪明的模型可能会想出办法，通过提供有偏见的回答而非准确的评估来达成评估目标。

## File System Tools

文件系统访问是我们可以赋予智能体的最强大能力之一。表面上看，它很简单——读取文件、写入文件、列出目录。但其影响远超基本的 I/O 操作。文件成为智能体的记忆、工作空间，以及与更广泛系统交互的接口。

### 如何将文件用作智能体记忆，这种方法有哪些优势？

文件可以作为短期记忆的便笺本，智能体可以在处理流程时写下自己的想法、先前尝试的结果和笔记。其优势包括：避免因过多 token 而使上下文窗口膨胀，降低成本和延迟，并实现跨多次运行的持久化。智能体可以在未来的会话中引用这些文件，以回忆先前的工作，而无需重新处理这些信息。

### 当多个智能体协同工作时，文件如何促进智能体间的通信？

文件可以作为多个智能体之间的共享通信渠道。每个智能体都可以将其当前正在处理的内容写入共享文件，并在开始新任务之前读取该文件，以了解其他智能体正在做什么。这可以防止智能体重复工作或相互干扰彼此的任务。它的作用类似于一份实时协作文档，智能体通过它来协调各自的活动。

### 在为智能体工具实现错误处理时，应考虑哪些重要事项？

在为智能体工具实现错误处理时，必须返回智能体能够理解并据此采取行动的有意义的字符串消息，而不是仅仅抛出错误。例如，如果智能体传入了无效的路径格式，工具应返回一条描述性消息，说明出了什么问题以及可接受的格式是什么。这有助于智能体在下一次尝试时纠正错误。还应考虑文件大小限制、二进制文件以及通过代码检查和提示描述进行输入验证等问题。

### 代理工具通常实现的四种基本文件系统操作是什么？

代理工具通常实现的四种基本文件系统操作包括：

1. 读取文件（readFile）：获取指定路径的文件内容。
2. 写入文件（writeFile）：将内容写入指定路径的文件。
3. 列出目录（listFiles）：获取指定目录下的文件和子目录列表。
4. 删除文件或目录（deleteFile）：移除指定路径的文件或目录。

### 怎样判断工具由谁执行？

工具的定义方和执行方可以不同。客户端工具由应用运行，应用负责权限和结果回传。服务端工具由模型提供商运行。Anthropic 定义的 API Bash 工具仍由客户端实现，Code Execution 则由 Anthropic 的容器执行。OpenAI 的 Shell 工具也同时支持客户端执行和托管执行。 [Claude 工具文档](https://platform.claude.com/docs/en/agents-and-tools/tool-use/overview) · [OpenAI Shell](https://developers.openai.com/api/docs/guides/tools-shell)

### 在 LLM 和网络搜索的语境中，什么是“grounding”？

Grounding 指的是确保你的 LLM 在做出决策之前拥有准确、最新的信息。它意味着 LLM 通过访问真实、当前的信息而“扎根于事实”，通常是通过提供来自互联网最新数据的程序化网络搜索 API 来实现。

## Context Management

### LLM 中上下文窗口的“中间迷失”问题是什么？

“中间迷失”问题是指 LLM 难以记住或准确处理位于大型上下文窗口中间位置的信息。模型往往能更好地记住上下文开头和结尾的信息，但对中间内容处理困难，因为这些 token 会受到其前后 token 的强烈影响。因此，上下文窗口中的位置安排对准确性很重要。

### 在 LLM 的上下文窗口中接近 token 上限会带来哪些实际后果？

长输入会占用输出空间，并可能增加生成首个 token 的延迟和输入成本。模型也可能遗漏夹在大量文本中间的细节。因此 Agent 会在达到硬上限前为回答和后续工具结果留出空间。

### LLM 的上下文窗口 token 计算通常是如何构成的？

上下文窗口约束一次模型请求的输入与输出。输入包括系统提示、工具声明、本次选入的历史和当前问题。最大输出额度是上限，实际要给回答预留多少空间取决于模型和任务。文本与 token 的换算取决于分词器、语言和内容，中文、URL 和命令日志的比例也可能不同。

本项目在每个模型步骤前用本地分词器估算输入；工具返回以后，下一步会将新增结果也算进去。网关返回的用量可以用于核对估算。整轮累计用量可能包含多次请求中重复发送的内容，窗口占用看单次请求。

### 什么是上下文管理的滑动窗口（或逐出）方法，它有哪些关键权衡？

滑动窗口按 token 预算将较早的消息移出下一次请求。这种方法实现简单，没有生成摘要的开销，但模型可能失去早期约束。选择边界时应保留完整问答，或者让工具调用与对应结果成组移出。如果另有会话档案，移出窗口的原文仍可按需查回。

### 什么是 RAG（检索增强生成），它如何在 LLM 应用中管理上下文？

RAG 将内容转换为嵌入（以十进制数字数组表示的多维向量），并将其存储在向量数据库中。当用户提交查询时，该查询也会被向量化，并绘制在相同的多维空间中。数学算法会确定哪些已存储的向量在语义上与查询向量最接近，并且只检索这些相关信息并将其添加到上下文窗口中。这就像使用教科书的术语表，只查找与某个问题相关的页面，而不是阅读整本书。

### 用于上下文管理的子代理独立窗口策略是什么，它有哪些优缺点？

该策略涉及启动多个 LLM 代理，每个代理都有自己的上下文窗口。优点：关注点清晰分离，每个任务都能获得自己完整的上下文预算，父代理只能看到语义输出结果，而不是所有详细的工具调用和结果。缺点：协调开销高，结果仍然必须进行总结，而且整体上会形成更复杂的架构。

### 本项目如何压缩上下文并保留可核对的原文？

1. 在本地估算下一步的输入。配置了模型窗口时，本项目以 80% 作为输入预算，给后续输出和估算误差预留空间。
2. 超过预算时，优先选取已完成的旧轮次。将旧摘要与新移出的内容交给当前模型生成滚动摘要，记录仍有效的约束、用户的修正、关键事实、待办和相关记录 ID。摘要调用本身也要计入请求成本。
3. 用摘要、保留的近期消息和当前问题组成下一次请求。长工具输出可先给出预览和记录 ID。会话档案独立保留采集到的内容，直到本次 CLI 运行结束。

### 压缩后怎样找回搜索结果或长日志中的细节？

假设上次搜索返回两条结果，助手只介绍了第一条。紧接着问“第二条的 URL 是什么”时，模型可以从原先的 `tool` 消息中找到它。若数轮后摘要已省略链接，Agent 可以按工具名和查询词在会话档案中找到当时的记录，再读取第二条结果。重新联网可能得到不同的排序。

长日志也能用相同的方式核对。例如，工具返回了一份含有断言错误的测试日志。先搜索 `expected`，取回记录 ID 和命中位置，再从该位置附近按页读取 `expected` 和 `actual`。采集上限决定档案实际保存了多少内容，读取上限决定每次取回多少。分页只能访问已保存的部分。[Codex CLI 历史查询接口](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/ext/history-notes/src/requests.rs#L86-L159)

### 在基于 LLM 的系统中，压缩系统提示词的作用是什么？

压缩系统提示词提供了一组指令，告诉 LLM 如何压缩或总结对话历史。由于压缩涉及一个拥有自身上下文窗口的 LLM，系统提示词定义了 LLM 应保留哪些内容（关键决策、结论、重要上下文、事实、待处理的任务或问题以及总体目标），以及如何格式化摘要，以便对话能够自然地继续。

### 可以配合压缩使用什么策略，以保留在摘要过程中可能丢失的用户特定细节？

可以实现自动事实提取策略：每条用户消息都由一个单独的 LLM 处理，由其识别并提取个人事实和用户偏好。这些提取出的事实会被单独存储，然后注入到每个对话实例中。这样可确保即使用户对话历史被压缩或摘要，关于用户的重要细节（如偏好）仍能保留。

### 在压缩对话消息时，为什么要过滤掉角色为 "system" 的消息？

系统消息通常包含系统提示词，不应包含在摘要中，因为它们是针对 LLM 行为的指令，而不是需要摘要的实际对话内容的一部分。

### 在压缩后的消息数组中，为什么建议以 assistant 角色消息结尾，而不是以 user 角色消息结尾？

```
{
  role: "assistant",
  content: "I understand. I've reviewed the summary of our convo and I'm ready to continue. How can I help?"
}
```

以 assistant 角色消息结尾可以防止在压缩后的消息被反馈给 agent 时，LLM 自动生成另一个响应。如果以 user 角色消息结尾，agent 会将其理解为需要立即响应。由于压缩通常发生在对话进行中、且轮到用户发言的时候，因此以 assistant 消息结尾能够正确地定位对话流程。

## Shell & Code Execution

### Shell 如何让智能体完成反馈闭环？

文件工具让 Agent 定位、读取和修改目标。Shell 让它用当前环境的工具链验证修改。比如先编辑一个函数，再运行 `pnpm test`，读到失败的断言后修正实现。相同的闭环也适用于整理目录、转换文档和批量处理数据。为读文件、搜索和编辑提供结构化工具，可以直接表达意图和目标路径。涉及管道、项目脚本或现有 CLI 时，再用 Shell。

```mermaid
flowchart LR
    Model["模型生成工具调用"] --> Policy["宿主校验参数和权限"]
    Policy --> Runner["本机执行器启动进程"]
    Runner --> UI["终端界面显示增量输出"]
    Runner --> Result["结构化结果或执行会话 ID"]
    Result --> Model
```

应用端的 `execute` 函数源码不会随工具声明自动发送给模型。执行端需要把可用于下一步决策的事实写入结果，比如实际 shell、工作目录、退出码、截断状态或会话 ID。文件内容、网页和命令输出都可能带有指令形状的文本，权限决定应来自用户或宿主策略。 [AI SDK v5 工具调用](https://ai-sdk.dev/v5/docs/ai-sdk-core/tools-and-tool-calling)

### 「代码执行」可能指什么？

| 能力 | 执行方式 | 适用场景 |
| --- | --- | --- |
| 工作区 Shell | CLI 启动 PowerShell、Bash 等 shell，由 shell 解释命令文本。 | 运行构建、Git、测试、管道和已有项目脚本。 [Codex Shell 设计](https://openai.com/index/inside-the-codex-sandbox/#how-the-harness-leverages-the-sandbox) |
| 本地脚本执行 | Agent 将源码保存为脚本，执行器直接以程序路径和 `argv` 启动本机解释器。Shell 字符不会在启动层被解释，程序仍受执行环境的权限约束。 | 临时运行 Python 或 JavaScript，复用同一套输出、超时与取消。 [Node.js 子进程](https://nodejs.org/api/child_process.html) |
| 托管解释器 | 提供商准备容器，接收输入文件并返回输出或制品。 | 分析上传的数据、生成图表或文件。 [OpenAI Code Interpreter](https://developers.openai.com/api/docs/guides/tools-code-interpreter) · [Claude API Code Execution](https://platform.claude.com/docs/en/agents-and-tools/tool-use/code-execution-tool) |
| Code Mode | 模型生成 JavaScript 来编排已经注册的工具。比如并行读十个文件，在脚本内筛选后只把相关行交回模型。脚本能调用哪些工具由宿主决定。 | 减少多步工具调用的模型往返和中间结果。 [Claude Code Mode](https://code.claude.com/docs/en/code-mode) · [Codex Code Mode 运行时](https://github.com/openai/codex/blob/main/codex-rs/code-mode-runtime/src/runtime/globals.rs) |

本地执行与模型推理可以分别部署。CLI 可以保留模型网关，同时把命令和脚本留在用户自己的机器上。仍要明确哪些输出被送回模型、保存为会话记录或记录到遥测服务。本地模型是另一项选择，采用时要单独验证工具调用和结果回传。

### 成熟 CLI 怎样组织命令和后台进程？

| 产品 | 命令接口和状态 | 输出与 Windows 行为 |
| --- | --- | --- |
| Pi | 内置命令使用独立的非交互进程，适合启动后等待结束的一次性调用。 | Windows 默认可解析 Git Bash，也提供 PowerShell 工具。执行继承启动账户的权限，隔离由外部环境提供。 [Windows 文档](https://docs.pi.dev/latest/windows) · [安全模型](https://docs.pi.dev/latest/security) |
| DeepSeek Harness（DSH） | `pwsh` 和 `bash` 将命令交给独立执行器。长命令可登记为任务，通过 `job_output`、`job_list` 和 `job_kill` 管理。持久 PowerShell 和交互式终端有专门的工具。 | Windows 的普通进程由 Job Object 管理，受限执行器另行应用 ACL 策略。 [PowerShell 工具](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/shell/tool-pwsh/README.md) · [任务工具](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/jobs/tool-jobs/README.md) · [本地子进程](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/subprocess/subprocess-local/README.md) |
| Codex CLI | `exec_command` 在等待窗口内返回退出结果，仍在运行时返回 `session_id`。`write_stdin` 可轮询输出，也可向支持输入的进程写入内容。 | 同一个入口可以使用普通管道或显式请求 PTY。进程管理与操作系统隔离分层。 [Shell 工具定义](https://github.com/openai/codex/blob/main/codex-rs/core/src/tools/handlers/shell_spec.rs) · [进程管理器](https://github.com/openai/codex/blob/main/codex-rs/core/src/unified_exec/process_manager.rs) |
| Claude Code | Bash 使用独立的非交互进程，成功的前台调用可在符合条件时保留工作目录。长任务可以显式后台运行，在特定配置中前台超时也会转后台。 | 运行时将输出写入工作文件，短结果直接返回，部分长结果提供预览和路径。也有原生 PowerShell 工具。 [Bash 行为](https://code.claude.com/docs/en/tools-reference#bash-tool-behavior) · [PowerShell 工具](https://code.claude.com/docs/en/tools-reference#powershell-tool) |

一次性工具的接口最小。任务式接口让模型显式控制后台运行，并可以用同一组查询工具管理多种任务。可续接进程接口让模型从短命令自然过渡到长任务，代价是要管理会话归属、输出游标和可靠的进程回收。

### `spawn` 和 `stdio` 如何连接父子进程？

`spawn` 启动一个子进程。程序路径指定要启动的可执行文件，`args` 是传给它的参数数组，`cwd` 是它解析相对路径的起点。比如从工作区启动 `git.exe`，传入 `['status', '--short']`，Git 就会从这个目录查找仓库。启动结果通常提供进程 ID，可以用它跟踪子进程，再等待退出并读取退出码。文件访问仍由子进程的权限决定。 [Node.js 子进程](https://nodejs.org/api/child_process.html#child_processspawncommand-args-options)

`stdio` 指三条标准流。`stdin` 接收输入，`stdout` 输出结果，`stderr` 输出诊断。`pipe` 在父子进程之间接入字节管道，`inherit` 让子进程使用调用者已有的标准流。如果调用者的流已被上一级进程接成管道，继承后字节也会流向上一级。具体 API 可能公开可实时读写的流，也可能只在退出后返回捕获到的字节。 [Node.js 标准流配置](https://nodejs.org/api/child_process.html#optionsstdio)

### 命令结束、等待结束和输出结束有什么区别？

- **等待窗口**决定本次工具调用何时返回。如果窗口结束时进程还在运行，可以返回会话 ID 和已收集的输出。
- **执行期限**决定何时请求终止进程。默认是否设硬超时、后台任务可以存活多久，都要单独定义。
- **输出预算**决定保留和回传多少数据。达到上限后仍需排空管道，避免进程被未读取的输出阻塞。模型可按游标读取增量，界面可以独立查看同一段输出。
- **进程退出与进程树清理**是不同的事件。根进程退出后，继承管道的后代仍可能输出。停止操作应等待后端确认，结果应区分退出、启动失败、超时、取消和权限拒绝。取消也不会撤销已落盘的改动。 [Node.js 子进程事件](https://nodejs.org/api/child_process.html#event-close) · [DSH 子进程契约](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/subprocess.md)

### 普通管道、PTY 和 TUI 各解决什么问题？

普通管道适合批处理，可以分别采集 `stdout` 和 `stderr`。PTY（伪终端）为子进程提供控制台能力，例如接收键盘、查询窗口行列数、使用光标和全屏界面。Windows 的 PTY 接口叫 ConPTY。ConPTY 的宿主侧也通过字节通道通信，附着到它的程序可以像在真实控制台里一样工作。启动开发服务器或等待构建可以直接用普通管道，交互式调试器通常需要 PTY。 [Microsoft ConPTY](https://learn.microsoft.com/en-us/windows/console/creating-a-pseudoconsole-session)

TUI 负责用户看到的对话、输入框、审批和进程列表。Codex CLI 使用 Rust 的 Ratatui、Crossterm 和自有终端渲染逻辑。Nano 选用 TypeScript 的 OpenTUI Core 保持现有应用结构，普通文本日志由界面控件渲染。 [Codex TUI 源码](https://github.com/openai/codex/blob/main/codex-rs/tui/src/tui.rs) · [OpenTUI 渲染器](https://opentui.com/docs/core-concepts/renderer/)

全屏界面由应用维护对话的滚动区域，便于同时显示审批和运行中的进程。内联界面可以把已完成的对话写入外层终端的滚动历史，并保留底部输入区，但调整窗口宽度和重绘时需要额外处理。OpenTUI 提供全屏与 `split-footer` 两种对应的渲染模式。本项目计划首发全屏，重点验证 Windows Terminal 和 VS Code 集成终端中的中文输入、多行粘贴和退出恢复。 [OpenTUI 渲染模式](https://opentui.com/docs/core-concepts/renderer/#choose-a-screen-mode) · [Codex 历史插入源码](https://github.com/openai/codex/blob/main/codex-rs/tui/src/insert_history.rs)

`createCliRenderer()` 将 OpenTUI 的组件树画到 Nano 所在的外层终端。`EmbeddedTerminalRenderable` 是其中负责显示子终端的一块组件。它将 VT 控制序列解析成字符、颜色和光标状态，也把用户按键编码成终端输入。`node-pty` 负责在 Windows 上创建 ConPTY、启动子进程、交换字节和调整行列数。Nano 负责把组件和 PTY 连起来，并在退出后清理两者。 [OpenTUI 渲染器](https://opentui.com/docs/core-concepts/renderer/) · [OpenTUI 嵌入终端](https://opentui.com/docs/components/embedded-terminal/) · [node-pty](https://github.com/microsoft/node-pty)

### Nano 为什么保留 ESM，OpenTUI 怎样调用 Windows 原生库？

ESM（ECMAScript Modules）是现代 JavaScript 的标准模块格式，用 `import` 和 `export` 声明依赖和导出。Node.js 也支持使用 `require()` 和 `module.exports` 的 CommonJS，现有库仍广泛使用它。Nano 已通过 `package.json` 的 `"type": "module"` 和 TypeScript 的 `NodeNext` 使用 ESM。OpenTUI Core 在 Node 上使用异步 ESM 模块图，同步 `require('@opentui/core')` 无法完成加载，因此项目继续保留 ESM。 [Node.js ESM](https://nodejs.org/api/esm.html) · [OpenTUI 运行时支持](https://opentui.com/docs/getting-started/runtime-support/)

FFI（Foreign Function Interface）允许 JavaScript 加载原生 DLL 并调用其函数。OpenTUI 的 Node 路线要求 Node.js 26.4.0 或更高，并在启动 Node 时传入 `--experimental-ffi`。Nano 首发限定在 26.x，以 pnpm 安装仓库自己的 Node。Windows x64 需要匹配的 `@opentui/core-win32-x64` 原生包。它以可选依赖分发，其他平台可跳过，Windows x64 的原生渲染仍需实际安装。导入 Core 只验证模块加载，创建渲染器才会调用原生库。 [Node.js FFI](https://nodejs.org/download/release/v26.4.0/docs/api/ffi.html) · [OpenTUI 部署](https://opentui.com/docs/ship/deploy/)

交互入口计划先检查运行时，再用 `import()` 动态加载 Core。需要补上 FFI 启动参数时，用 `process.execPath` 指向的实际 Node 可执行文件、项目确定的脚本路径和固定启动参数重启一次，并沿用原终端和退出状态。开发入口用仓库的 `tsx` 加载 TypeScript，发布入口执行 `dist` 内的 JavaScript。`--help` 和 `eval` 无需初始化 TUI。 [Node.js `process.execPath`](https://nodejs.org/api/process.html#processexecpath) · [tsx 加载方式](https://tsx.hirok.io/dev-api/node-cli) · [阶段 0 实施计划](https://github.com/georgehuan1994/nano-cli-agent/blob/5e5133120ecc853c94deb94e695f77c34abe01ac/docs/local-execution-implementation-plan.md#阶段-0--核验运行时和进程原语)

## Sandboxed Execution

### 批准、工作目录、进程管理和沙箱各约束什么？

| 机制 | 作用 |
| --- | --- |
| 参数校验和审批 | 校验工具请求，决定是否按所申请的权限启动。 |
| 工作目录 `cwd` | 决定命令解析相对路径的起点。文件系统访问由进程权限与执行策略决定。 |
| 进程树管理 | 跟踪、取消并回收该命令拥有的进程。Windows Job Object 可以统一管理一组进程。 |
| 沙箱 | 在进程实际访问资源时执行约束。文件读取、写入、网络和资源配额都需要各自的实施机制。 |

这些控制可以组合。例如，用户批准运行构建，执行器用工作区权限启动命令，系统检查它的写入，Job Object 负责在取消后回收进程树。把模型凭据排除在子进程环境之外可以减少一类泄露途径，工作区内的 `.env` 文件仍由文件读取权限控制。 [Codex 权限与沙箱](https://openai.com/index/inside-the-codex-sandbox/) · [Windows Job Objects](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects)

### 本机写入限制、容器、VM 和语言运行时怎样选？

| 方案 | 取舍 |
| --- | --- |
| 本机操作系统约束 | 直接利用现有工具链和工作副本。macOS 可用 Seatbelt，Linux 可用 bubblewrap 等机制，Windows 需要自己的后端。要分别核对每个平台对文件和网络的保证。 [Codex 沙箱实现](https://openai.com/index/inside-the-codex-sandbox/#codex-sandbox-implementation) · [Claude 沙箱](https://code.claude.com/docs/en/sandboxing#os-level-enforcement) |
| WSL2 或自托管 Linux 容器 | 适合 Linux 项目和可复现的工具链。WSL2 提供 Linux 执行环境，文件挂载、Windows 互操作和网络仍需按目标权限配置。容器的挂载和控制 socket 决定它能触及哪些宿主资源。 [WSL 配置](https://learn.microsoft.com/en-us/windows/wsl/wsl-config) · [Docker 安全模型](https://docs.docker.com/engine/security/) |
| 独立 VM 加隔离副本 | 在来宾系统安装工具并处理副本，通过受控回写带回改动。可以收紧宿主文件和网络的暴露范围，代价是多维护一份运行环境。 [Windows Sandbox 配置](https://learn.microsoft.com/en-us/windows/security/application-security/application-isolation/windows-sandbox/windows-sandbox-configure-using-wsb-file) |
| 语言运行时 | 适合局限在特定语言和开放接口里的任务，例如 Code Mode 的工具编排。隔离能力取决于宿主暴露的接口和外层约束。Node.js 明确要求用其他机制隔离不受信任的代码。 [Node.js `vm` 文档](https://nodejs.org/api/vm.html) |

### 原生 Windows 能复用哪些执行组件？

- `codex sandbox` 可以让其他程序本地运行受约束的命令。Codex App Server 另有沙箱命令执行协议，可通过标准流连接。接入者需要维护 Codex 二进制和对应的协议版本。 [Codex 沙箱复用](https://openai.com/index/inside-the-codex-sandbox/#using-the-codex-sandbox-command) · [Codex App Server](https://learn.chatgpt.com/docs/app-server#command-execution)
- Microsoft Execution Containers（MXC）提供 Node SDK，适合直接集成 Windows 原生隔离。采用前要探测当前 Windows 构建、SDK 和 Node 的组合，尤其要验证标准流和 PTY。 [MXC Node SDK](https://github.com/microsoft/mxc/blob/main/sdk/node/README.md)
- DSH 的 `AclSandbox` 可由其他 Node 程序直接调用。它负责初始化和执行写入约束。Agent 可以另行实现命令接口、审批和输出策略，保留对执行生命周期的控制。 [DSH Windows ACL API](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/sandbox/sandbox-windows-acl/README.md#direct-api)

### DSH 的 Windows 工作区限制有哪些边界？

ACL（Access Control List）是 Windows 对象的访问控制列表。每条 ACE（Access Control Entry）为 SID 标识的用户、组或其他安全身份授予或拒绝权限。DSH 的 `AclSandbox` 组合受限进程令牌、NTFS ACL 和 Low 完整性标签，将额外限制施加在文件写入和删除上。宿主文件读取、联网和进程可见性仍受原有权限控制。NTFS 硬链接共享底层文件对象，存在路径边界的例外。工作区 ACL 和标签可以在进程退出后保留。 [Windows ACL](https://learn.microsoft.com/en-us/windows/win32/secauthz/access-control-lists) · [DSH Windows ACL 后端](https://unpkg.com/@deepseek-ai/dsh-sandbox-windows-acl@0.2.2-rc.5/README.zh.md)

需要在工作区外安装工具或修改文件时，审批界面应展示实际命令或文件操作、工作目录和理由。一次批准用于当前操作，会话批准可用于后续工具请求，撤销时恢复工作区模式并处理还在运行的本机权限进程。已有命令的权限在启动时确定。对于单次批准启动的本机权限 PTY，之后由模型发送的输入是新的操作。Windows 管理员权限继续由 UAC 管理。 [DSH 单次授权](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/sandbox/sandbox/README.md#denied-calls-and-escalation) · [Codex 终端输入审批](https://github.com/openai/codex/blob/main/codex-rs/core/src/unified_exec/stdin_approval.rs) · [Windows UAC](https://learn.microsoft.com/en-us/windows/security/application-security/application-control/user-account-control/how-it-works)

### 为什么受限命令经过独立 Node helper？

固定版本 `@deepseek-ai/dsh-sandbox-windows-acl@0.2.2-rc.5` 的 `spawn({ command, args, cwd, stdio })` 返回 `pid` 和 `wait()`。默认 `pipe` 捕获 `stdout` 和 `stderr`，在 `wait()` 完成后返回两个 `Buffer` 和退出码。`stdio: 'inherit'` 让受限进程共享 helper 的标准流，`wait()` 此时返回退出码和空输出缓冲区。Nano 给 helper 接入三条管道后，可以边运行边读输出，并给仍在运行的命令写入输入。独立 helper 也把底层同步等待留在子进程，主界面的事件循环可以继续工作。 [固定版本 API](https://unpkg.com/@deepseek-ai/dsh-sandbox-windows-acl@0.2.2-rc.5/lib/types/index.d.ts) · [固定版本进程源码](https://unpkg.com/@deepseek-ai/dsh-win32-process@0.2.2-rc.5/src/process.ts)

`inherit` 路径使用 Windows Job Object 回收受控进程树。Job 可以把命令和它创建的后代作为一组。启用 `kill-on-close` 时，最后一个 Job 句柄关闭会终止组内仍在运行的进程。探针需要检查正常退出和 helper 异常退出时的后代存活状态。 [Windows Job Objects](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects)

### `TEMP`、`TMP` 和 PowerShell 语言模式有什么关系？

`TEMP` 和 `TMP` 是进程环境变量，供运行时和工具选择临时文件目录。Windows `GetTempPathW()` 优先查 `TMP`，Node.js 的 `os.tmpdir()` 在 Windows 上优先查 `TEMP`。`AclSandbox` 的 `tempDir: null` 跳过对额外临时目录的独立授权。Nano 计划将两个变量都指向已获写权限的工作区内的会话临时目录。工具从环境变量取得路径，Windows 依据 ACL 和令牌检查写入。 [Windows `GetTempPathW`](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-gettemppathw) · [Node.js `os.tmpdir()`](https://nodejs.org/api/os.html#ostmpdir) · [AclSandbox 固定版本说明](https://unpkg.com/@deepseek-ai/dsh-sandbox-windows-acl@0.2.2-rc.5/README.zh.md)

PowerShell 的 `FullLanguage` 允许完整语言功能，`ConstrainedLanguage` 会限制 `Add-Type` 和部分 .NET 调用。固定版本使用 `tempDir: null` 时，PowerShell 的启动检查和主机策略都可能影响语言模式。受限进程启动其他程序时还可能遇到管道权限问题。探针应读取 `$ExecutionContext.SessionState.LanguageMode`，并按实际调用方式运行 PowerShell、Git、Node 和 pnpm。 [PowerShell 语言模式](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_language_modes) · [AclSandbox 兼容性说明](https://unpkg.com/@deepseek-ai/dsh-sandbox-windows-acl@0.2.2-rc.5/README.zh.md)

### 阶段 0 的最小依赖探针验证什么？

探针是只有必要依赖和断言的小程序。从打包产物和干净目录安装，可以核对匹配平台的原生库和运行资产是否齐全。实际创建渲染器、画一帧和销毁，用来验证渲染及外层终端恢复。真实 ConPTY 验证交互输入、输出、行列数变化、退出和清理。单独的 AclSandbox 探针验证工作区写入、流式输入输出及进程树回收。验收记录固定通过的依赖版本和发现的兼容性限制。 [阶段 0 实施计划](https://github.com/georgehuan1994/nano-cli-agent/blob/5e5133120ecc853c94deb94e695f77c34abe01ac/docs/local-execution-implementation-plan.md#阶段-0--核验运行时和进程原语)

## 本项目的执行方案取舍

| 决策问题 | 讨论过的路线 | 选定方案与原因 |
| --- | --- | --- |
| 执行在哪里发生？ | 托管执行 API、自托管容器、本机执行、复用其他 Agent CLI。 | Windows 原生执行，沿用本机 PowerShell、文件和工具链。现有模型网关继续负责推理。复用 DSH 的执行组件，以 Codex CLI 作为接口与交互参考。未来通过执行后端适配 macOS 和 Linux。 |
| 默认允许改哪些文件？ | 直接使用本机权限、在原目录约束写入、隔离副本后审查回写。 | 启动目录就是工作区，默认启用 DSH 式写入约束。选择直接操作原目录以保留工作流，并接受 ACL 和完整性标签的持久变化及部分隔离边界。用户可显式使用本机权限。 |
| 工作中需要扩大权限怎么办？ | 启动另一会话、单次批准、批准后用于当前会话。 | 同一界面提供「仅允许本次」「允许本会话」「拒绝」。安装器可以在启动前申请，用户可恢复工作区权限。同一会话的结果和上下文仍可继续使用。 |
| 怎样重构 `runCommand`？ | Pi 式一次性调用、DSH 式命令加显式任务、Codex 式可续接进程。 | 选 Codex 式交互。`execCommand` 统一启动短命令和长进程，`writeStdin` 续读或写入，列表和停止工具管理会话。`runCode` 走相同的执行层，结构化文件工具专注路径和编辑。 |
| 怎样替换 Ink？ | 保留或扩展 Ink、用 Rust Ratatui 写薄前端、用 OpenTUI 保留 TypeScript。 | 选 OpenTUI Core 与 node-pty，现有 TypeScript 代码和界面可共用同一个 Node 运行时。开发时由 pnpm 安装项目级 Node 26，交互入口开启 FFI。 [OpenTUI 运行时支持](https://opentui.com/docs/getting-started/runtime-support/) |
| 受限模式也开放 PTY 吗？ | 两种权限模式都接 PTY，或先验证本机权限模式的 ConPTY。 | 首版在本机权限模式开放 PTY，默认受限模式先提供可续接管道。受限 PTY 要额外验证受限令牌、终端启动方式和后代进程回收的组合。 |

当前交互工具注册表还未注册真实 Shell。单轮 `shell-tools` 目前只评估是否选择 `runCommand`，多轮评估使用内存工作区模拟 `ls` 和 `cat`。迁移后，选择评估应检验模型能否在 Shell、文件工具和直接回答之间正确路由。模拟评估检验多步行为，Windows 本机集成测试检验真实写入、权限审批、输出截断、PTY 和进程回收。执行契约、依赖验证和每个阶段的完成条件见实施计划。 [当前工具注册表](../src/agent/tools/registry.ts) · [现有评估说明](../README.md#运行评估) · [分阶段实施计划](https://github.com/georgehuan1994/nano-cli-agent/blob/5e5133120ecc853c94deb94e695f77c34abe01ac/docs/local-execution-implementation-plan.md)
