# 模块、crate 与仓库范围索引

[研究报告](../codex-cli-research.md) · [Nano 采用建议](../codex-cli-nano-adoption.md)

基于 `git ls-tree -rz --name-only HEAD` 与 `codex-rs/Cargo.toml:1`，固定到提交 `68a2a735ea`。清点 **11,146 个跟踪路径**，其中 **10,577 个在 `codex-rs/`**。工作区清单显式列出 **175 个成员**。此外有 **6 个包级 Cargo 清单** 位于显式成员清单之外，另有根工作区清单本身。

每个路径按最深包目录或外围子目录只计一次，父包计数排除单独列出的嵌套测试包。包行给出主要职责和实际可定位入口，深入调用链见专题章节。本表的范围是源码模块和工程组件，测试、生成 schema、快照和 vendored 资源纳入计数。

## 175 个显式成员

### 终端与交互

[终端与交互](02-tui-and-interaction.md)

| 包目录 | 职责 | 入口 | 路径数 |
| --- | --- | --- | ---: |
| `codex-rs/ansi-escape` | 终端 ANSI 控制序列处理 | `codex-rs/ansi-escape/src/lib.rs` | 5 |
| `codex-rs/mermaid` | 将 Mermaid 内容投影为适合终端的图 | `codex-rs/mermaid/src/lib.rs` | 23 |
| `codex-rs/terminal-detection` | 探测宿主终端及相关能力 | `codex-rs/terminal-detection/src/lib.rs` | 5 |
| `codex-rs/tui` | 终端对话、工具、差异与工作区侧栏 | `codex-rs/tui/src/lib.rs` | 3194 |
| `codex-rs/utils/elapsed` | 耗时的用户可读格式 | `codex-rs/utils/elapsed/src/lib.rs` | 3 |
| `codex-rs/utils/fuzzy-match` | 文件、菜单等交互的模糊匹配 | `codex-rs/utils/fuzzy-match/src/lib.rs` | 3 |
| `codex-rs/utils/image` | 图像解码、优化和模型输入编码 | `codex-rs/utils/image/src/lib.rs` | 7 |

### 运行时与模型

[运行时与模型](03-runtime-model-and-state.md)

| 包目录 | 职责 | 入口 | 路径数 |
| --- | --- | --- | ---: |
| `codex-rs/agent-graph-store` | 持久化 Agent 间的拓扑与归属关系 | `codex-rs/agent-graph-store/src/lib.rs` | 7 |
| `codex-rs/agent-identity` | 在运行时和协议间传递 Agent 身份 | `codex-rs/agent-identity/src/lib.rs` | 3 |
| `codex-rs/agent-roles` | 定义专职 Agent 角色及其配置 | `codex-rs/agent-roles/src/lib.rs` | 6 |
| `codex-rs/async-utils` | 异步任务和同步原语的公共支撑 | `codex-rs/async-utils/src/lib.rs` | 4 |
| `codex-rs/attachment-store` | 为当前会话持久化可引用附件 | `codex-rs/attachment-store/src/lib.rs` | 4 |
| `codex-rs/codex-api` | 模型 API、响应流与服务端数据映射 | `codex-rs/codex-api/src/lib.rs` | 69 |
| `codex-rs/codex-client` | 共享 HTTP、流式请求与网络错误抽象 | `codex-rs/codex-client/src/lib.rs` | 8 |
| `codex-rs/codex-home` | 解析用户侧 Codex 状态和配置目录 | `codex-rs/codex-home/src/lib.rs` | 5 |
| `codex-rs/collaboration-mode-templates` | 协作模式的提示素材 | `codex-rs/collaboration-mode-templates/src/lib.rs` | 5 |
| `codex-rs/config` | 多来源配置装配、类型和覆盖 | `codex-rs/config/src/lib.rs` | 130 |
| `codex-rs/config-schema` | 生成配置 schema 供编辑器和客户端使用 | `codex-rs/config-schema/src/main.rs` | 3 |
| `codex-rs/context-fragments` | 有来源的上下文片段和渲染表示 | `codex-rs/context-fragments/src/lib.rs` | 10 |
| `codex-rs/core` | 线程、任务、模型步骤、工具执行和事件编排 | `codex-rs/core/src/lib.rs` | 1315 |
| `codex-rs/core-api` | 核心功能对外使用的领域合同 | `codex-rs/core-api/src/lib.rs` | 3 |
| `codex-rs/ext/goal` | 目标状态服务、轮次提示与持久化 | `codex-rs/ext/goal/src/lib.rs` | 18 |
| `codex-rs/ext/history-notes` | 有边界的会话历史查询与上下文回填 | `codex-rs/ext/history-notes/src/lib.rs` | 13 |
| `codex-rs/ext/memories` | 记忆注入、写入生命周期与装配 | `codex-rs/ext/memories/src/lib.rs` | 23 |
| `codex-rs/ext/queue` | 持久化用户输入队列与空闲调度 | `codex-rs/ext/queue/src/lib.rs` | 5 |
| `codex-rs/features` | 声明特性阶段、默认值和启用条件 | `codex-rs/features/src/lib.rs` | 7 |
| `codex-rs/history` | 供输入和会话检索使用的历史能力 | `codex-rs/history/src/lib.rs` | 21 |
| `codex-rs/keyring-store` | 系统钥匙串和凭据持久化 | `codex-rs/keyring-store/src/lib.rs` | 7 |
| `codex-rs/lmstudio` | LM Studio 本地模型提供方适配 | `codex-rs/lmstudio/src/lib.rs` | 4 |
| `codex-rs/login` | 登录流程和可用凭据装配 | `codex-rs/login/src/lib.rs` | 92 |
| `codex-rs/memories/read` | 记忆注入、来源引用与读取分类 | `codex-rs/memories/read/src/lib.rs` | 8 |
| `codex-rs/memories/write` | 记忆提取、分阶段归并和持久化 | `codex-rs/memories/write/src/lib.rs` | 37 |
| `codex-rs/model-provider` | 模型提供方客户端接口与选择适配 | `codex-rs/model-provider/src/lib.rs` | 57 |
| `codex-rs/model-provider-info` | 模型提供方可配置地址、类型与能力 | `codex-rs/model-provider-info/src/lib.rs` | 8 |
| `codex-rs/models-manager` | 模型列表、能力元数据与缓存 | `codex-rs/models-manager/src/lib.rs` | 22 |
| `codex-rs/ollama` | Ollama 本地模型与拉取入口适配 | `codex-rs/ollama/src/lib.rs` | 9 |
| `codex-rs/prompts` | 模型和工作模式共用的提示资产 | `codex-rs/prompts/src/lib.rs` | 56 |
| `codex-rs/protocol` | 事件、领域条目、模型数据与公用类型 | `codex-rs/protocol/src/lib.rs` | 100 |
| `codex-rs/protocol/tests/support` | 协议构建、解析和兼容测试夹具 | `codex-rs/protocol/tests/support/lib.rs` | 3 |
| `codex-rs/response-debug-context` | 模型请求阶段的诊断上下文 | `codex-rs/response-debug-context/src/lib.rs` | 3 |
| `codex-rs/rollout` | 会话记录写入、持久化和重放输入 | `codex-rs/rollout/src/lib.rs` | 50 |
| `codex-rs/rollout-trace` | 显式启用的深度记录与确定性重放 | `codex-rs/rollout-trace/src/lib.rs` | 45 |
| `codex-rs/runtime-agent-instance` | 运行中 Agent 会话实例与句柄合同 | `codex-rs/runtime-agent-instance/src/lib.rs` | 14 |
| `codex-rs/secrets` | 凭据引用或敏感值存储边界 | `codex-rs/secrets/src/lib.rs` | 6 |
| `codex-rs/state` | 持久化线程、用量、任务和业务状态 | `codex-rs/state/src/lib.rs` | 158 |
| `codex-rs/thread-context-ids` | 线程上下文标识生成和传递 | `codex-rs/thread-context-ids/src/lib.rs` | 4 |
| `codex-rs/thread-context-ids/tests/support` | 线程上下文标识的边界测试帮助 | `codex-rs/thread-context-ids/tests/support/lib.rs` | 3 |
| `codex-rs/thread-manager-sample` | ThreadManager 和事件合同使用样例 | `codex-rs/thread-manager-sample/src/main.rs` | 4 |
| `codex-rs/thread-store` | 线程持久化、控制面访问与存储抽象 | `codex-rs/thread-store/src/lib.rs` | 90 |
| `codex-rs/tool-call-id` | 工具调用标识及其生成和解析 | `codex-rs/tool-call-id/src/lib.rs` | 3 |
| `codex-rs/turn-milestones` | 轮次关键阶段的结构化标记 | `codex-rs/turn-milestones/src/lib.rs` | 4 |
| `codex-rs/user-input` | 承接用户文本、附件与输入表达的合同 | `codex-rs/user-input/src/lib.rs` | 8 |
| `codex-rs/utils/cache` | 有界同步缓存基础 | `codex-rs/utils/cache/src/lib.rs` | 5 |
| `codex-rs/utils/cached-str` | 历史和协议共享重复字符串 | `codex-rs/utils/cached-str/src/lib.rs` | 3 |
| `codex-rs/utils/critical-path` | 在轮次耗时中归类关键路径 | `codex-rs/utils/critical-path/src/lib.rs` | 6 |
| `codex-rs/utils/home-dir` | 系统用户目录定位 | `codex-rs/utils/home-dir/src/lib.rs` | 3 |
| `codex-rs/utils/json-to-toml` | 配置值在两种结构格式之间转换 | `codex-rs/utils/json-to-toml/src/lib.rs` | 3 |
| `codex-rs/utils/model-facing-id` | 会话中面向模型的短 ID 与内部映射 | `codex-rs/utils/model-facing-id/src/lib.rs` | 6 |
| `codex-rs/utils/oss` | TUI 与非交互入口共享的本地模型辅助 | `codex-rs/utils/oss/src/lib.rs` | 3 |
| `codex-rs/utils/stream-parser` | 增量字节流及 UTF-8 分片解析 | `codex-rs/utils/stream-parser/src/lib.rs` | 11 |
| `codex-rs/utils/string` | 共享文本、JSON、长度和截断处理 | `codex-rs/utils/string/src/lib.rs` | 6 |
| `codex-rs/utils/template` | 提示和少量结构化文本的模板处理 | `codex-rs/utils/template/src/lib.rs` | 4 |

### 工具与执行

[工具与执行](04-tools-execution-and-extensions.md)

| 包目录 | 职责 | 入口 | 路径数 |
| --- | --- | --- | ---: |
| `codex-rs/agent-message-board-client` | Agent 消息板的客户端访问合同 | `codex-rs/agent-message-board-client/src/lib.rs` | 7 |
| `codex-rs/agent-message-board-host` | 宿主侧消息板、命名空间与状态装配 | `codex-rs/agent-message-board-host/src/lib.rs` | 3 |
| `codex-rs/apply-patch` | 结构化补丁解析、校验、应用及实际变更 | `codex-rs/apply-patch/src/lib.rs` | 101 |
| `codex-rs/bwrap` | Linux bubblewrap 后端构建或选择支撑 | `codex-rs/bwrap/src/main.rs` | 5 |
| `codex-rs/code-mode` | Code Mode 会话提供、可用性与 Host 调用 | `codex-rs/code-mode/src/lib.rs` | 23 |
| `codex-rs/code-mode-host` | 运行代码宿主并控制传输和并发容量 | `codex-rs/code-mode-host/src/lib.rs` | 39 |
| `codex-rs/code-mode-protocol` | 代码单元、工具目录与宿主协议合同 | `codex-rs/code-mode-protocol/src/lib.rs` | 20 |
| `codex-rs/code-mode-runtime` | 执行代码、调用工具和产生结构化结果 | `codex-rs/code-mode-runtime/src/lib.rs` | 53 |
| `codex-rs/codex-mcp` | 将 Codex 会话能力暴露为 MCP server | `codex-rs/codex-mcp/src/lib.rs` | 77 |
| `codex-rs/connectors` | Connector 能力、身份与描述 | `codex-rs/connectors/src/lib.rs` | 24 |
| `codex-rs/core-plugin-common` | Core 与扩展共享的插件管理基础 | `codex-rs/core-plugin-common/src/lib.rs` | 7 |
| `codex-rs/core-plugins` | 插件装配、提供方和候选能力 | `codex-rs/core-plugins/src/lib.rs` | 121 |
| `codex-rs/direct-tool-timing` | 原生工具分派与运行时间测量 | `codex-rs/direct-tool-timing/src/lib.rs` | 7 |
| `codex-rs/environment-id` | 标识工具和文件操作使用的执行环境 | `codex-rs/environment-id/src/lib.rs` | 4 |
| `codex-rs/exec-server` | 本地或远端执行、进程和文件系统服务 | `codex-rs/exec-server/src/lib.rs` | 219 |
| `codex-rs/exec-server-cli` | 执行服务操作和启动命令入口 | `codex-rs/exec-server-cli/src/lib.rs` | 16 |
| `codex-rs/exec-server-protocol` | 执行服务的进程、文件系统及控制协议 | `codex-rs/exec-server-protocol/src/lib.rs` | 12 |
| `codex-rs/exec-server/tests/support` | 执行服务的跨模块集成夹具 | `codex-rs/exec-server/tests/support/lib.rs` | 4 |
| `codex-rs/execpolicy` | 执行规则解析、配置读写与评估入口 | `codex-rs/execpolicy/src/lib.rs` | 13 |
| `codex-rs/execpolicy-rules` | 内存规则、匹配结果与执行决策 | `codex-rs/execpolicy-rules/src/lib.rs` | 8 |
| `codex-rs/ext/agent-message-board` | 线程级 Agent 消息板扩展 | `codex-rs/ext/agent-message-board/src/lib.rs` | 8 |
| `codex-rs/ext/connectors` | 插件应用与连接声明加载 | `codex-rs/ext/connectors/src/lib.rs` | 4 |
| `codex-rs/ext/extension-api` | 可注册的线程、模型、上下文与工具贡献接口 | `codex-rs/ext/extension-api/src/lib.rs` | 34 |
| `codex-rs/ext/git-attribution` | 版本控制记录的 Agent 来源归因 | `codex-rs/ext/git-attribution/src/lib.rs` | 6 |
| `codex-rs/ext/guardian-reviewer` | 授权复核会话管理和同步决策 | `codex-rs/ext/guardian-reviewer/src/lib.rs` | 56 |
| `codex-rs/ext/guardian-v2` | 第二代复核接线、同步审查及异步评分 | `codex-rs/ext/guardian-v2/src/lib.rs` | 57 |
| `codex-rs/ext/guardian-v3` | 基于消息与证据的第三代复核扩展 | `codex-rs/ext/guardian-v3/src/lib.rs` | 30 |
| `codex-rs/ext/image-generation` | 图像工具请求、产物与展示条目 | `codex-rs/ext/image-generation/src/lib.rs` | 10 |
| `codex-rs/ext/items` | 扩展能力拥有的有类型展示事件 | `codex-rs/ext/items/src/lib.rs` | 7 |
| `codex-rs/ext/mcp` | MCP 能力和插件连接扩展接入核心 | `codex-rs/ext/mcp/src/lib.rs` | 21 |
| `codex-rs/ext/multi-env-copy-file` | 受控的跨执行环境文件复制 | `codex-rs/ext/multi-env-copy-file/src/lib.rs` | 15 |
| `codex-rs/ext/skills` | Skill 发现、目录渲染、激活和来源 | `codex-rs/ext/skills/src/lib.rs` | 90 |
| `codex-rs/ext/web-search` | 网页检索工具、结果与请求接线 | `codex-rs/ext/web-search/src/lib.rs` | 13 |
| `codex-rs/external-agent-migration` | 发现并迁移其他 Agent 的配置与资源 | `codex-rs/external-agent-migration/src/lib.rs` | 66 |
| `codex-rs/file-search` | 有界文件索引、查询、评分与结果刷新 | `codex-rs/file-search/src/lib.rs` | 9 |
| `codex-rs/file-system` | 本地和远端文件系统及环境访问接口 | `codex-rs/file-system/src/lib.rs` | 9 |
| `codex-rs/file-watcher` | 目录或文件变化监听、节流与去抖 | `codex-rs/file-watcher/src/lib.rs` | 4 |
| `codex-rs/git-utils` | 读取工作树、差异和版本控制状态 | `codex-rs/git-utils/src/lib.rs` | 24 |
| `codex-rs/guardian-context` | 授权复核使用的请求和环境事实 | `codex-rs/guardian-context/src/lib.rs` | 56 |
| `codex-rs/hooks` | Hook 事件、声明、执行与结果 | `codex-rs/hooks/src/lib.rs` | 69 |
| `codex-rs/linux-sandbox` | Linux 执行环境的启动辅助 | `codex-rs/linux-sandbox/src/lib.rs` | 61 |
| `codex-rs/message-board` | 消息板的领域状态和事件合同 | `codex-rs/message-board/src/lib.rs` | 30 |
| `codex-rs/message-board-mcp` | 用于消息板的 MCP 入口与会话接线 | `codex-rs/message-board-mcp/src/lib.rs` | 13 |
| `codex-rs/mxc-sandbox` | Windows MXC 执行隔离适配和启动配置 | `codex-rs/mxc-sandbox/src/lib.rs` | 11 |
| `codex-rs/network-policy-types` | 网络权限配置和规则共享类型 | `codex-rs/network-policy-types/src/lib.rs` | 3 |
| `codex-rs/network-proxy` | 在执行边界应用网络访问与审批约束 | `codex-rs/network-proxy/src/lib.rs` | 87 |
| `codex-rs/plugin` | 插件清单、能力、来源和被加载产物 | `codex-rs/plugin/src/lib.rs` | 8 |
| `codex-rs/plugin-archive-verification` | 验证下载插件归档及签名材料 | `codex-rs/plugin-archive-verification/src/lib.rs` | 15 |
| `codex-rs/plugin-host` | 独立插件进程启动、分帧与回收 | `codex-rs/plugin-host/src/lib.rs` | 8 |
| `codex-rs/process-hardening` | 进程启动阶段加固与明示的平台限制 | `codex-rs/process-hardening/src/lib.rs` | 4 |
| `codex-rs/rmcp-client` | 连接和调用外部 MCP 服务器 | `codex-rs/rmcp-client/src/lib.rs` | 133 |
| `codex-rs/sandboxing` | 沙箱策略选择、平台转换和执行计划 | `codex-rs/sandboxing/src/lib.rs` | 41 |
| `codex-rs/shell-command` | Shell 参数及平台命令语义 | `codex-rs/shell-command/src/lib.rs` | 24 |
| `codex-rs/skills` | Skill 文档、选择、提及和调用领域合同 | `codex-rs/skills/src/lib.rs` | 78 |
| `codex-rs/tcp-tunnel` | 受控环境之间的双向连接基础设施 | `codex-rs/tcp-tunnel/src/lib.rs` | 14 |
| `codex-rs/tools` | 工具声明、schema、发现、路由合同和结果表示 | `codex-rs/tools/src/lib.rs` | 56 |
| `codex-rs/utils/absolute-path` | 处理绝对且可校验的路径类型 | `codex-rs/utils/absolute-path/src/lib.rs` | 6 |
| `codex-rs/utils/approval-presets` | 审批和权限配置预设 | `codex-rs/utils/approval-presets/src/lib.rs` | 3 |
| `codex-rs/utils/git-discovery` | 并发受限且可复用的 Git 根查找 | `codex-rs/utils/git-discovery/src/lib.rs` | 4 |
| `codex-rs/utils/head-tail-buffer` | 稳定前缀与最新尾部组成的有界输出 | `codex-rs/utils/head-tail-buffer/src/lib.rs` | 4 |
| `codex-rs/utils/output-truncation` | 针对工具、错误和命令输出的统一预算 | `codex-rs/utils/output-truncation/src/lib.rs` | 4 |
| `codex-rs/utils/path-uri` | 跨平台文件 URI 和工作区路径表示 | `codex-rs/utils/path-uri/src/lib.rs` | 12 |
| `codex-rs/utils/path-utils` | 路径、链接、文件元数据和原子写入基础 | `codex-rs/utils/path-utils/src/lib.rs` | 7 |
| `codex-rs/utils/plugins` | 插件路径、提及语法与连接器帮助 | `codex-rs/utils/plugins/src/lib.rs` | 6 |
| `codex-rs/utils/process` | 构造跨平台子进程及控制台策略 | `codex-rs/utils/process/src/lib.rs` | 4 |
| `codex-rs/utils/pty` | 伪终端启动、输入输出与回收合同 | `codex-rs/utils/pty/src/lib.rs` | 42 |
| `codex-rs/utils/sandbox-summary` | 将权限配置投影为可读摘要 | `codex-rs/utils/sandbox-summary/src/lib.rs` | 4 |
| `codex-rs/v8-poc` | 试验 V8 工作方式的独立程序 | `codex-rs/v8-poc/src/lib.rs` | 4 |
| `codex-rs/windows-sandbox-rs/tests/support` | Windows 沙箱多进程测试的系统账户协调 | `codex-rs/windows-sandbox-rs/tests/support/src/lib.rs` | 3 |
| `codex-rs/windows-sandbox-service` | Windows 沙箱服务及执行请求衔接 | `codex-rs/windows-sandbox-service/src/lib.rs` | 39 |
| `codex-rs/worktree` | 托管 Git worktree 的创建、线程归属和回收 | `codex-rs/worktree/src/lib.rs` | 10 |

### 协议与分发

[协议与分发](05-protocol-sdks-and-delivery.md)

| 包目录 | 职责 | 入口 | 路径数 |
| --- | --- | --- | ---: |
| `codex-rs/analytics` | 会话、轮次与工具客户端事件的分析管道 | `codex-rs/analytics/src/lib.rs` | 36 |
| `codex-rs/app-server` | 交互客户端使用的线程和轮次 JSON-RPC 服务 | `codex-rs/app-server/src/lib.rs` | 417 |
| `codex-rs/app-server-client` | 应用服务器内嵌和远程客户端适配 | `codex-rs/app-server-client/src/lib.rs` | 33 |
| `codex-rs/app-server-daemon` | 应用服务器后台进程和生命周期管理 | `codex-rs/app-server-daemon/src/lib.rs` | 40 |
| `codex-rs/app-server-protocol` | RPC 类型、版本化业务对象和 schema 生成 | `codex-rs/app-server-protocol/src/lib.rs` | 1275 |
| `codex-rs/app-server-protocol-noop-macros` | 生产构建使用的 schema 派生占位宏 | `codex-rs/app-server-protocol-noop-macros/src/lib.rs` | 3 |
| `codex-rs/app-server-remote-client` | 不依赖 Core 的远程消息编解码与客户端 | `codex-rs/app-server-remote-client/src/lib.rs` | 7 |
| `codex-rs/app-server-test-client` | 手工或集成验证 app-server 的客户端 | `codex-rs/app-server-test-client/src/lib.rs` | 13 |
| `codex-rs/app-server-transport` | 应用服务器连接、出站消息和关闭传输 | `codex-rs/app-server-transport/src/lib.rs` | 39 |
| `codex-rs/arg0` | 同一二进制按调用名进入不同启动路径 | `codex-rs/arg0/src/lib.rs` | 4 |
| `codex-rs/aws-auth` | AWS 模型通路的身份和请求签名适配 | `codex-rs/aws-auth/src/lib.rs` | 9 |
| `codex-rs/backend-client` | 产品后台 API 的 Rust 客户端 | `codex-rs/backend-client/src/lib.rs` | 25 |
| `codex-rs/build-info` | 构建信息和分发版本的运行时访问 | `codex-rs/build-info/src/lib.rs` | 5 |
| `codex-rs/cli` | 主二进制命令入口、分发和启动 | `codex-rs/cli/src/lib.rs` | 148 |
| `codex-rs/cloud-client` | 云任务创建、状态和结果访问 | `codex-rs/cloud-client/src/lib.rs` | 28 |
| `codex-rs/cloud-config` | 云环境配置与能力装配 | `codex-rs/cloud-config/src/lib.rs` | 18 |
| `codex-rs/codex-backend-openapi-models` | 后台 API 生成的类型合同 | `codex-rs/codex-backend-openapi-models/src/lib.rs` | 24 |
| `codex-rs/codex-experimental-api-macros` | 为实验性 API 对象生成类型配套能力 | `codex-rs/codex-experimental-api-macros/src/lib.rs` | 3 |
| `codex-rs/diagnostics` | 诊断码、数据和可观测状态 | `codex-rs/diagnostics/src/lib.rs` | 4 |
| `codex-rs/exec` | 非交互执行、结构化进度和进程退出码 | `codex-rs/exec/src/lib.rs` | 44 |
| `codex-rs/feedback` | 用户反馈与可选诊断提交边界 | `codex-rs/feedback/src/lib.rs` | 18 |
| `codex-rs/http-client` | 通用 HTTP 请求和客户端传输 | `codex-rs/http-client/src/lib.rs` | 59 |
| `codex-rs/http-headers-helper` | 公共 HTTP 标头处理 | `codex-rs/http-headers-helper/src/lib.rs` | 4 |
| `codex-rs/install-context` | 识别安装产物、渠道及其运行环境 | `codex-rs/install-context/src/lib.rs` | 5 |
| `codex-rs/otel` | 日志、追踪、指标和出口设置 | `codex-rs/otel/src/lib.rs` | 58 |
| `codex-rs/otel-trace-websocket` | 追踪数据的 WebSocket 输出通路 | `codex-rs/otel-trace-websocket/src/lib.rs` | 3 |
| `codex-rs/realtime-webrtc` | 实时语音及数据通道的 WebRTC 连接 | `codex-rs/realtime-webrtc/src/lib.rs` | 17 |
| `codex-rs/responses-api-proxy` | Responses API 传输代理的独立入口 | `codex-rs/responses-api-proxy/src/lib.rs` | 14 |
| `codex-rs/statsig` | 实验参数、Gate 与遥测配置访问 | `codex-rs/statsig/src/lib.rs` | 7 |
| `codex-rs/test-binary-support` | CLI 及各服务测试的候选二进制支持 | `codex-rs/test-binary-support/lib.rs` | 3 |
| `codex-rs/uds` | 本地 IPC 套接字与跨平台连接封装 | `codex-rs/uds/src/lib.rs` | 8 |
| `codex-rs/user-verification` | 需要确认身份或用户在场的校验交互 | `codex-rs/user-verification/src/lib.rs` | 24 |
| `codex-rs/utils/audio` | 音频准备、转换与时长成本估算 | `codex-rs/utils/audio/src/lib.rs` | 5 |
| `codex-rs/utils/cargo-bin` | 测试时定位构建产物与运行依赖 | `codex-rs/utils/cargo-bin/src/lib.rs` | 6 |
| `codex-rs/utils/cli` | 公共 CLI 参数、配置覆盖及审批选项 | `codex-rs/utils/cli/src/lib.rs` | 15 |
| `codex-rs/utils/redacted-string` | 敏感字符串的安全视图与序列化 | `codex-rs/utils/redacted-string/src/lib.rs` | 3 |
| `codex-rs/utils/rustls-provider` | Rustls 加密提供方初始化 | `codex-rs/utils/rustls-provider/src/lib.rs` | 5 |
| `codex-rs/utils/sleep-inhibitor` | 活跃轮次期间保持系统运行的适配 | `codex-rs/utils/sleep-inhibitor/src/lib.rs` | 8 |
| `codex-rs/voice-host` | 语音宿主入口与流式会话桥接 | `codex-rs/voice-host/src/main.rs` | 37 |
| `codex-rs/websocket-auth` | WebSocket 握手与认证公共逻辑 | `codex-rs/websocket-auth/src/lib.rs` | 4 |
| `codex-rs/websocket-client` | 客户端 WebSocket 连接的基础实现 | `codex-rs/websocket-client/src/lib.rs` | 8 |
| `codex-rs/workload-identity` | 工作负载身份的类型和认证材料 | `codex-rs/workload-identity/src/lib.rs` | 9 |

## 其余包级清单

| 包目录 | 职责 | 入口 | 路径数 | 专题 |
| --- | --- | --- | ---: | --- |
| `codex-rs/app-server/tests/common` | 应用服务器协议的测试客户端和消息夹具 | `codex-rs/app-server/tests/common/lib.rs` | 17 | [协议与分发](05-protocol-sdks-and-delivery.md) |
| `codex-rs/chatgpt` | ChatGPT 产品客户端和账户相关调用 | `codex-rs/chatgpt/src/lib.rs` | 7 | [协议与分发](05-protocol-sdks-and-delivery.md) |
| `codex-rs/core/tests/common` | Core 会话、网络和工具的集成测试基础 | `codex-rs/core/tests/common/lib.rs` | 25 | [运行时与模型](03-runtime-model-and-state.md) |
| `codex-rs/message-history` | 用户输入历史存储与读取 | `codex-rs/message-history/src/lib.rs` | 6 | [运行时与模型](03-runtime-model-and-state.md) |
| `codex-rs/windows-sandbox-rs` | Windows 沙箱核心、受限进程和平台执行接口 | `codex-rs/windows-sandbox-rs/src/lib.rs` | 124 | [工具与执行](04-tools-execution-and-extensions.md) |
| `tools/argument-comment-lint` | 项目自有 Rust 参数注释检查工具 | `tools/argument-comment-lint/src/lib.rs` | 30 | [协议与分发](05-protocol-sdks-and-delivery.md) |

## 构建、文档、SDK 和外围模块

| 路径组 | 职责 | 路径数 |
| --- | --- | ---: |
| `.cargo` | 仓库级 Cargo 配置 | 1 |
| `.github` | CI、发行工作流、自动化与仓库协作配置 | 7 |
| `.github/ISSUE_TEMPLATE` | CI、发行工作流、自动化与仓库协作配置 | 6 |
| `.github/actions` | 可复用动作 | 23 |
| `.github/codex` | CI、发行工作流、自动化与仓库协作配置 | 5 |
| `.github/scripts` | CI、发行工作流、自动化与仓库协作配置 | 65 |
| `.github/workflows` | CI 与发行工作流 | 31 |
| `.vscode` | 编译或调试编辑器配置 | 3 |
| `仓库根文件` | 工作区级构建、许可、开发和依赖配置 | 33 |
| `bazel/build-info` | 构建工具链、锁文件和发布规则 | 1 |
| `bazel/extensions` | 构建工具链、锁文件和发布规则 | 2 |
| `bazel/modules` | 构建工具链、锁文件和发布规则 | 2 |
| `bazel/platforms` | 构建工具链、锁文件和发布规则 | 2 |
| `bazel/rules` | 构建工具链、锁文件和发布规则 | 15 |
| `bazel/schema` | 构建工具链、锁文件和发布规则 | 3 |
| `bazel/toolchains` | 构建工具链、锁文件和发布规则 | 1 |
| `bazel/tools` | 构建工具链、锁文件和发布规则 | 2 |
| `codex-cli` | npm 包装、脚本和本机兼容测试 | 2 |
| `codex-cli/bin` | npm 薄启动器 | 1 |
| `codex-cli/scripts` | npm 分发相关构建和脚本 | 4 |
| `codex-cli/tests` | 原生命令包装回归 | 2 |
| `codex-rs/.cargo` | Rust 工作区元数据、构建脚本、开发文档、非成员资产 | 2 |
| `codex-rs/.config` | Cargo 测试运行的过滤和配置 | 1 |
| `codex-rs/[工作区文件]` | Rust 工作区元数据、构建脚本、开发文档、非成员资产 | 11 |
| `codex-rs/docs` | Rust 工作区元数据、构建脚本、开发文档、非成员资产 | 2 |
| `codex-rs/memories` | Rust 工作区元数据、构建脚本、开发文档、非成员资产 | 1 |
| `codex-rs/scripts` | Rust 工作区元数据、构建脚本、开发文档、非成员资产 | 2 |
| `codex-rs/vendor` | Rust 工作区专用的依赖与构建设施 | 51 |
| `docs` | 项目说明、交互与开发文档 | 15 |
| `patches` | 构建外部依赖的既有补丁与适配 | 34 |
| `scripts` | 构建、自动化、验收和打包脚本 | 20 |
| `scripts/codex_package` | 多平台分发布局、元数据和冒烟检查 | 23 |
| `scripts/install` | 构建、自动化、验收和打包脚本 | 3 |
| `scripts/mcp_conformance` | MCP 协议一致性检查 | 12 |
| `sdk/python` | Python SDK，驱动 app-server RPC | 89 |
| `sdk/python-runtime` | Python 平台本机运行时分发 | 5 |
| `sdk/typescript` | TypeScript SDK，驱动非交互 JSONL | 32 |
| `third_party/openssl` | 外部基础库、语音、V8 和资源集成 | 2 |
| `third_party/powershell` | 外部基础库、语音、V8 和资源集成 | 1 |
| `third_party/sqlite` | 外部基础库、语音、V8 和资源集成 | 3 |
| `third_party/v8` | V8 构建支撑和补丁 | 36 |
| `third_party/voice` | 语音依赖构建与上游说明 | 50 |
| `third_party/wezterm` | 外部基础库、语音、V8 和资源集成 | 1 |
| `third_party/wine` | 外部基础库、语音、V8 和资源集成 | 1 |
| `tools` | 仓库维护、验证和开发工具 | 1 |

外围模块的实际入口和构建验证见[协议、SDK 与分发](05-protocol-sdks-and-delivery.md)。

## 大型 crate 的直接源码子模块

各表给出直接子目录及属本包的跟踪文件数。源码直属文件如入口、类型、事件分派和测试计入表末，专题正文提供相关调用链。

### `codex-rs/core/src`

[运行时与模型](03-runtime-model-and-state.md)

| 子模块 | 职责 | 路径数 |
| --- | --- | ---: |
| `codex-rs/core/src/agent` | Agent 角色、控制与跨线程运行 | 61 |
| `codex-rs/core/src/apps` | 应用连接适配 | 2 |
| `codex-rs/core/src/client` | 核心请求和流处理 | 1 |
| `codex-rs/core/src/compact_audio` | 音频上下文裁剪 | 1 |
| `codex-rs/core/src/config` | 核心配置装配 | 42 |
| `codex-rs/core/src/context` | 项目与请求上下文 | 113 |
| `codex-rs/core/src/context_manager` | 上下文保留、压缩与更新 | 11 |
| `codex-rs/core/src/environment_selection` | 执行环境选择 | 1 |
| `codex-rs/core/src/exec_policy` | 本地执行规则接入 | 5 |
| `codex-rs/core/src/guardian` | 授权事实、复核和证据 | 33 |
| `codex-rs/core/src/hook_runtime` | 线程和工具阶段的 Hook | 2 |
| `codex-rs/core/src/mcp_tool_call` | 外部工具调用的回执和映射 | 5 |
| `codex-rs/core/src/plugins` | 插件加载和使用入口 | 11 |
| `codex-rs/core/src/realtime_conversation` | 实时会话和音频控制 | 7 |
| `codex-rs/core/src/realtime_history` | 实时会话的历史转换 | 2 |
| `codex-rs/core/src/rollout_budget` | 会话数据的预算 | 1 |
| `codex-rs/core/src/sandboxing` | 核心层执行权限和判定 | 1 |
| `codex-rs/core/src/session` | 会话生命周期与逐步采样 | 94 |
| `codex-rs/core/src/state` | 当前线程和轮次运行状态 | 7 |
| `codex-rs/core/src/tasks` | 任务类型与轮次生命周期 | 9 |
| `codex-rs/core/src/thread_manager` | 线程创建、复用和列表控制 | 6 |
| `codex-rs/core/src/tools` | 工具声明、分派、执行和回执 | 137 |
| `codex-rs/core/src/turn_timing` | 轮次阶段与执行耗时 | 6 |
| `codex-rs/core/src/unified_exec` | 命令、PTY、进程和输出 | 21 |
| `codex-rs/core/src/utils` | 核心内部共享适配 | 2 |
| 源码直属文件 | 入口、数据表示、运行时接线与归属测试 | 156 |

### `codex-rs/tui/src`

[终端与交互](02-tui-and-interaction.md)

| 子模块 | 职责 | 路径数 |
| --- | --- | ---: |
| `codex-rs/tui/src/analytics` | 交互分析事件 | 88 |
| `codex-rs/tui/src/app` | 顶层状态、协议投影与工作区侧栏 | 538 |
| `codex-rs/tui/src/app_backtrack` | 会话回退交互 | 3 |
| `codex-rs/tui/src/app_server_session` | 内嵌与远端的类型化 RPC 接入 | 31 |
| `codex-rs/tui/src/backend_banners` | 后端通知和阻塞提示 | 2 |
| `codex-rs/tui/src/bin` | 调试与可执行入口 | 1 |
| `codex-rs/tui/src/bottom_pane` | 输入、模式、审批与快捷动作 | 559 |
| `codex-rs/tui/src/chatwidget` | 会话消息、工具条目和输入协调 | 650 |
| `codex-rs/tui/src/clipboard_copy` | 内容复制 | 11 |
| `codex-rs/tui/src/clipboard_paste` | 输入粘贴与图片 | 9 |
| `codex-rs/tui/src/config_panel` | 全屏配置工作区 | 25 |
| `codex-rs/tui/src/custom_terminal` | Ratatui 绘制和终端更新 | 6 |
| `codex-rs/tui/src/dot` | 交互启动辅助 | 25 |
| `codex-rs/tui/src/empty_state_animation` | 空闲占位动画 | 6 |
| `codex-rs/tui/src/exec_cell` | 命令和探索动作行 | 11 |
| `codex-rs/tui/src/external_agent_config_migration` | 迁移流程界面 | 15 |
| `codex-rs/tui/src/history_cell` | 各类型的历史渲染单元 | 134 |
| `codex-rs/tui/src/ide_context` | IDE 上下文适配 | 4 |
| `codex-rs/tui/src/image_decode` | 图像解析 | 2 |
| `codex-rs/tui/src/inline_visualization` | 内联图表与视觉条目 | 1 |
| `codex-rs/tui/src/keymap` | 键盘映射与默认键位 | 12 |
| `codex-rs/tui/src/keymap_setup` | 键位设置工作流 | 7 |
| `codex-rs/tui/src/markdown_copy` | Markdown 复制语义 | 3 |
| `codex-rs/tui/src/markdown_render` | Markdown 样式、布局和交互链接 | 52 |
| `codex-rs/tui/src/notifications` | 宿主通知 | 3 |
| `codex-rs/tui/src/onboarding` | 首次启动与登录 | 52 |
| `codex-rs/tui/src/pager_overlay` | 分页覆盖层 | 6 |
| `codex-rs/tui/src/pets` | 可选陪伴组件 | 10 |
| `codex-rs/tui/src/reactive` | 界面状态订阅和更新 | 2 |
| `codex-rs/tui/src/render` | Ratatui 组件与布局辅助 | 10 |
| `codex-rs/tui/src/resume_picker` | 会话选择器 | 10 |
| `codex-rs/tui/src/session_lock` | 会话入口的协调 | 4 |
| `codex-rs/tui/src/snapshots` | TUI 布局与样式回归期望 | 214 |
| `codex-rs/tui/src/status` | 用量和会话状态展示 | 37 |
| `codex-rs/tui/src/status_indicator_widget` | 进度指示组件 | 6 |
| `codex-rs/tui/src/statusline_provider` | 状态行数据来源 | 6 |
| `codex-rs/tui/src/streaming` | 流式文字与刷新控制 | 25 |
| `codex-rs/tui/src/style` | 主题和终端样式 | 3 |
| `codex-rs/tui/src/terminal_capabilities` | 终端能力判断 | 22 |
| `codex-rs/tui/src/terminal_hyperlinks` | 文件和网页终端链接 | 3 |
| `codex-rs/tui/src/thread_transcript` | 线程转录中间视图 | 12 |
| `codex-rs/tui/src/tooltips` | 操作提示 | 2 |
| `codex-rs/tui/src/transcript_image` | 对话中图像投影 | 3 |
| `codex-rs/tui/src/transcript_view` | 转录、焦点、查找、滚动与折叠 | 108 |
| `codex-rs/tui/src/tui` | 终端会话和事件循环 | 35 |
| `codex-rs/tui/src/ui_tree` | 交互树与界面结构测试 | 23 |
| 源码直属文件 | 入口、数据表示、运行时接线与归属测试 | 258 |

### `codex-rs/app-server/src`

[协议与分发](05-protocol-sdks-and-delivery.md)

| 子模块 | 职责 | 路径数 |
| --- | --- | ---: |
| `codex-rs/app-server/src/bin` | 服务启动入口 | 3 |
| `codex-rs/app-server/src/extensions` | 扩展 RPC 的装配 | 1 |
| `codex-rs/app-server/src/external_agent_migration` | 外部 Agent 迁移的服务协议 | 5 |
| `codex-rs/app-server/src/request_processors` | 请求处理器和权限范围 | 89 |
| `codex-rs/app-server/src/startup_config` | 启动配置与来源装配 | 2 |
| `codex-rs/app-server/src/turn_metadata` | 轮次元数据投影 | 4 |
| 源码直属文件 | 入口、数据表示、运行时接线与归属测试 | 101 |

### `codex-rs/exec-server/src`

[工具与执行](04-tools-execution-and-extensions.md)

| 子模块 | 职责 | 路径数 |
| --- | --- | ---: |
| `codex-rs/exec-server/src/client` | 执行服务客户端和传输 | 11 |
| `codex-rs/exec-server/src/discoverV2` | 执行环境能力发现 | 10 |
| `codex-rs/exec-server/src/environment` | 环境会话与端点 | 7 |
| `codex-rs/exec-server/src/local_process` | 本地进程适配 | 1 |
| `codex-rs/exec-server/src/no_follow` | 路径操作的链接约束 | 5 |
| `codex-rs/exec-server/src/noise_relay` | 受连接策略约束的中继传输 | 14 |
| `codex-rs/exec-server/src/proto` | 执行协议生成数据 | 2 |
| `codex-rs/exec-server/src/remote` | 远程环境的接入适配 | 11 |
| `codex-rs/exec-server/src/sandbox_integrity` | 沙箱环境状态和验证 | 10 |
| `codex-rs/exec-server/src/server` | 服务端 RPC 与运行环境管理 | 18 |
| 源码直属文件 | 入口、数据表示、运行时接线与归属测试 | 87 |

## 复核方式

以 `git ls-tree -rz --name-only 68a2a735ea` 读取跟踪路径，以 Python `tomllib` 解析同一提交的 `codex-rs/Cargo.toml`。独立枚举该树中的其他 `Cargo.toml`，分配文件给最长包路径前缀。最后核对所有包、外围目录和直属文件的计数之和等于 **11,146**。
