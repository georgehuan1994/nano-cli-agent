# Codex CLI 的客户端协议、SDK 与发布工程

[返回报告](../codex-cli-research.md) · [模块索引](./06-module-index.md) · [Nano 采用方案](../codex-cli-nano-adoption.md)

研究基线为本地 Codex `68a2a735ea`，提交日期 `2026-12-11`。下文 `codex-rs/…`、`sdk/…`、`scripts/…` 等为参考仓库路径，带有「Nano」标记的路径属于目标仓库。源码注册、运行时启用条件、测试工程和本机实跑结果分别说明。

## 1. 同一运行时怎样提供 TUI、脚本和桌面入口

本地 `codex` 是 Rust 多入口分派器。交互、`exec`、`app-server`、登录、模型诊断、MCP 和更新有各自的参数及输出合同，`arg0` 处理辅助程序入口、运行时与分发包内路径。`codex-cli` 的 Node 文件解析平台包中的 Rust 二进制，处理进程替换或子进程及退出，真正的线程和工具运行发生在 Rust 层。`codex-rs/cli/src/main.rs:125`、`codex-rs/cli/src/main.rs:1033`、`codex-rs/cli/src/main.rs:1229`、`codex-rs/cli/src/main.rs:1323`、`codex-rs/arg0/src/lib.rs:228`、`codex-cli/bin/codex.js:80`、`codex-cli/bin/codex.js:250`。

```text
                     终端 UI / exec 本地路径
                              ↓ 类型化通道
外部客户端 → stdio / 私有本地 socket / WebSocket → App Server 请求处理
                              ↓                         ↑
                          线程及 Turn           生命周期、增量、快照
                              ↓                         ↑
                          Core / 工具执行 → 外部协议投影
```

| Crate 或目录 | 职责及接口边界 | 核对入口 |
| --- | --- | --- |
| `codex-rs/cli`、`codex-rs/arg0`、`codex-rs/exec` | 多命令分派、辅助二进制定位和非交互执行。`exec` 的人工可读输出与 JSONL 由两个处理器投影，TTY 与管道可各自保持体验。 | `codex-rs/cli/src/main.rs:143`、`codex-rs/arg0/src/lib.rs:185`、`codex-rs/exec/src/lib.rs:1` |
| `codex-rs/app-server` | 把协议请求交给按职责拆分的处理器。线程、Turn、配置、账户、MCP、环境、文件、进程、反馈、远程控制和搜索有独立处理器。服务持有连接状态、监听器、出站消息与关闭准入，Core 保持执行权。 | `codex-rs/app-server/src/request_processors.rs:1`、`codex-rs/app-server/src/message_processor.rs:726`、`codex-rs/app-server/src/message_processor.rs:1208` |
| `codex-rs/app-server-protocol`、`codex-rs/codex-experimental-api-macros`、`codex-rs/app-server-protocol-noop-macros` | RPC 包装、公开数据类型、版本与实验字段、TS/JSON schema 导出和历史投影。协议保留名为 `v1` 的初始化基本类型，常用请求关联 `v2` 业务类型。正式宏负责 API 标注及 schema 钩子，noop 版本给不需要宏生成行为的构建提供兼容属性。 | `codex-rs/app-server-protocol/src/rpc.rs:17`、`codex-rs/app-server-protocol/src/protocol/v1.rs:29`、`codex-rs/app-server-protocol/src/protocol/common.rs:603`、`codex-rs/codex-experimental-api-macros/src/lib.rs:1`、`codex-rs/app-server-protocol-noop-macros/src/lib.rs:1` |
| `codex-rs/app-server-client`、`codex-rs/app-server-remote-client` | 统一嵌入式、远程与云端客户端调用形状。进程内热路径传类型化请求和事件，外部路径承担序列化、连接、丢事件提示。服务器主动请求通过独立的回复句柄回传。 | `codex-rs/app-server-client/README.md:27`、`codex-rs/app-server-client/src/lib.rs:287`、`codex-rs/app-server-remote-client/src/lib.rs:45`、`codex-rs/app-server-client/src/server_request.rs:39` |
| `codex-rs/app-server-transport`、`codex-rs/uds` | stdio 负责 JSON 消息分帧、阻塞 I/O 和 EOF 清理。Unix-domain socket 控制路径含所有权和连接校验，Windows 也有平台实现。WebSocket 负责握手、帧、连接认证和消息收发。 | `codex-rs/app-server/src/lib.rs:853`、`codex-rs/app-server-transport/src/transport/stdio.rs:77`、`codex-rs/app-server-transport/src/transport/unix_socket.rs:71`、`codex-rs/app-server-transport/src/transport/websocket.rs:161`、`codex-rs/uds/src/lib.rs:38` |
| `codex-rs/app-server-daemon` | 共享服务安装、启动、退出、恢复和更新的进程管理。配置、诊断、版本和进程身份有效性各有状态。README 将生命周期合同标为实验性，另有平台限制和外部 executor 选择约束。 | `codex-rs/app-server-daemon/README.md:3`、`codex-rs/app-server-daemon/README.md:11`、`codex-rs/app-server-daemon/src/launch.rs:22`、`codex-rs/app-server-daemon/src/backend/pid_identity.rs:70` |
| `codex-rs/app-server-test-client`、`codex-rs/app-server/tests/common`、`codex-rs/test-binary-support` | 可手动定位协议行为的客户端、启动本地协议子进程的集成 fixture、不同构建环境下测试辅助二进制分派的支撑。后两者属于验证基础设施。 | `codex-rs/app-server-test-client/README.md:1`、`codex-rs/app-server/tests/common/Cargo.toml:1`、`codex-rs/test-binary-support/lib.rs:26` |

### 一次请求如何变成可追踪的工具步骤

1. **连接协商。** Server 接受 `initialize`，记录客户端身份与能力后激活该连接，客户端可发送 `initialized`。普通请求需要通过连接初始化和方法级或字段级实验门禁。客户端可以声明部分通知不必发送。启动配置与协议实验开关各有约束，方法出现在生成类型中只能证明源码有定义。`codex-rs/app-server-protocol/src/protocol/v1.rs:29`、`codex-rs/app-server-protocol/src/protocol/v1.rs:57`、`codex-rs/app-server/src/request_processors/initialize_processor.rs:51`、`codex-rs/app-server/src/message_processor.rs:1021`。
2. **创建或恢复线程，再开始 Turn。** `thread/start` 或 `thread/resume` 确定线程身份和运行时。`turn/start` 解析输入，核对该线程是否允许直接输入，准备监听和配置，再向 Core 提交工作。请求队列可按处理作用域序列化，关机准入还会拦住排队后刚要执行的新工作。返回的 Turn ID 可用于把后续事件与当前提交关联。`codex-rs/app-server-protocol/src/protocol/common.rs:603`、`codex-rs/app-server/src/request_processors/thread_processor.rs:650`、`codex-rs/app-server/src/message_processor.rs:1044`、`codex-rs/app-server/src/request_processors/turn_processor.rs:650`、`codex-rs/app-server/src/request_processors/turn_processor.rs:834`。
3. **按稳定身份投影事件。** App Server 将 Core 事件投影成 `turn/started`、`item/started`、文本与命令输出增量、`item/completed`、`turn/diff/updated`、`turn/completed`。`ThreadItem` 的载荷区分文件变更、命令、消息和其他工具工作，呈现层可以在同一项目上从正在运行过渡到完成，再从完整结果提取打开文件、复制输出或查看差异的动作。逐行 Tool Output 与项目完成属于不同语义，轮次聚合 diff 也有自己的事件。`codex-rs/app-server-protocol/src/protocol/common.rs:2192`、`codex-rs/app-server-protocol/src/protocol/common.rs:2221`、`codex-rs/app-server-protocol/src/protocol/v2/item.rs:262`、`codex-rs/app-server/src/bespoke_event_handling.rs:166`、`codex-rs/app-server/src/bespoke_event_handling.rs:1307`、`codex-rs/app-server/src/bespoke_event_handling.rs:1539`。
4. **审批、插话和中断也经事务边界。** 命令或文件变更的审批是服务端主动发出的 RPC，回复由连接与请求身份相关联，另有 `serverRequest/resolved`。`turn/steer` 检查预期 Turn ID，`turn/interrupt` 进入同一运行时。客户端回复句柄只允许认领一次，底层连接失效时返回连接错误。这样 UI 能把等待批准、已回答、已取消或请求失效显示为清楚的状态。`codex-rs/app-server-protocol/src/protocol/common.rs:1195`、`codex-rs/app-server-protocol/src/protocol/common.rs:2013`、`codex-rs/app-server-protocol/src/protocol/common.rs:2226`、`codex-rs/app-server-client/src/server_request.rs:14`、`codex-rs/app-server/src/request_processors/turn_processor.rs:1298`、`codex-rs/app-server/src/request_processors/turn_processor.rs:1693`。

这种边界最值得 Nano 借鉴的是让项目状态和展示都由执行事实驱动。即使 TUI 和脚本共用运行时，也可以用同一批事件同时验证项目时间线与 JSONL。序列化成本、事件背压和向后兼容会进入公共合同，因此内部类型往外暴露前需要先选择稳定字段。

### 热重连、冷恢复和服务重启各保留什么

- **只读历史与继续运行。** `thread/read` 给客户端读取线程元数据及可选 Turn，`thread/resume` 参与加载运行时、恢复设置并连接后续事件。热恢复会把活动 Turn 状态和已持久化历史合并，补入分页结果，校正没有活动执行的旧状态。历史投影可以从 rollout line 产生增量，读状态还支持实验性 revision 检查与重读。`codex-rs/app-server-protocol/src/protocol/common.rs:959`、`codex-rs/app-server/src/request_processors/thread_processor.rs:4189`、`codex-rs/app-server/src/request_processors/thread_lifecycle.rs:1096`、`codex-rs/app-server-protocol/src/protocol/thread_history_projection.rs:21`、`codex-rs/app-server/README.md:176`。
- **先返回恢复结果，再向合格的连接重发仍待处理的服务端请求。** 已裁定审批的回复与仍有效的审批提示都依赖可靠排序。待处理 RPC 的重发属于审批或问询协调，持久化历史读取属于状态重建。套件有「另一个进程仍持有写入」及「中断结算挂起审批」用例。`codex-rs/app-server/src/request_processors/thread_lifecycle.rs:1343`、`codex-rs/app-server/src/request_processors/thread_lifecycle.rs:1376`、`codex-rs/app-server/src/outgoing_message.rs:643`、`codex-rs/app-server/tests/suite/v2/thread_resume.rs:553`、`codex-rs/app-server/tests/suite/v2/turn_interrupt.rs:249`。
- **背压有显式语义。** 嵌入式模式的请求和 runtime 队列有界，客户端 facade 的本地事件队列无界。读取端收到 `Lagged` 时，表示传输事件有缺口。具体处理看表面，当前 `exec` 给出警告而断连会报错，拥有历史视图的客户端适合重读快照。关键进程输出、终止和服务器请求有专门交付逻辑与队列满载试验。`codex-rs/app-server-client/README.md:58`、`codex-rs/app-server-remote-client/src/lib.rs:45`、`codex-rs/app-server/src/in_process.rs:117`、`codex-rs/app-server/src/in_process.rs:1381`、`codex-rs/exec/src/lib.rs:1792`。
- **守护进程更新额外处理过程状态。** 受管理服务可在停止或交接时记录恢复候选，在启动阶段消费文件并重建合格的线程。更新要比较安装与运行版本，处理中断和保留运行状态，自动更新受发行渠道、用户偏好与受管理设置约束。服务继续使用启动时继承的环境。`codex-rs/app-server/src/daemon_thread_recovery.rs:10`、`codex-rs/app-server/src/daemon_thread_recovery.rs:32`、`codex-rs/app-server-daemon/README.md:20`、`codex-rs/app-server-daemon/README.md:48`、`codex-rs/app-server-daemon/README.md:113`。

### 公共协议如何维护

方法清单将 wire name、参数、返回值、序列化范围及实验元数据挂到同一个定义。生成 TS 与 JSON schema 可以从同一方法注册处选择公开或实验导出，release 也依赖可定位的 schema fixture 入口。兼容核心包括新增字段默认值、旧客户端是否识别新增状态、实验字段在未协商时的拒绝语义，以及响应前后通知顺序。`codex-rs/app-server-protocol/src/protocol/common.rs:220`、`codex-rs/app-server-protocol/src/protocol/common.rs:401`、`codex-rs/app-server-protocol/src/protocol/common.rs:465`、`codex-rs/app-server-protocol/src/lib.rs:70`、`codex-rs/cli/src/main.rs:1569`、`bazel/schema/tools/python_codegen.py:1`。

## 2. 非交互执行与两种 SDK

`exec` 能从参数或 stdin 读提示、从存档恢复线程、使用临时线程、给出输出 schema 或写入末条消息。默认本地执行启动进程内 App Server 客户端，有授权的远程与云端路径入口另有可用性限制。JSON 模式 stdout 只发一行一个结构化事件，普通模式 stdout 输出末条消息，其他信息去 stderr。退出码判定由整个运行、异常及输出截断控制。事件处理器按 Turn 终态决定是否保留 final 输出，失败输出明确事件，工具命令自己的退出码保留在项目记录。`codex-rs/exec/src/cli.rs:72`、`codex-rs/exec/src/cli.rs:86`、`codex-rs/exec/src/cli.rs:97`、`codex-rs/exec/src/cli.rs:115`、`codex-rs/exec/src/lib.rs:1`、`codex-rs/exec/src/lib.rs:1149`、`codex-rs/exec/src/lib.rs:1792`、`codex-rs/exec/src/event_processor_with_jsonl_output.rs:712`、`codex-rs/exec/src/exec_events.rs:77`。

| 目录 | 对外接口 | 优势、边界与成本 |
| --- | --- | --- |
| `sdk/typescript` | `Codex` 创建或恢复逻辑线程，`Thread.runStreamed`/`run` 启动 `codex exec --experimental-json`，读 UTF-8 JSONL。流模式交付事件，聚合模式取最后消息、项目与用量。支持通过子进程参数带线程 ID、输出 schema、环境、工作目录、输入图片和取消。 | 每次执行以进程、退出和错误为基本边界，适合一次性自动化。包装需要维护原生包发现、子进程清理、临时文件及事件结构。SDK 的事件与 app-server JSON-RPC 有各自的 wire names。`sdk/typescript/src/exec.ts:95`、`sdk/typescript/src/exec.ts:174`、`sdk/typescript/src/exec.ts:203`、`sdk/typescript/src/thread.ts:106`、`sdk/typescript/src/thread.ts:122`、`sdk/typescript/src/outputSchemaFile.ts:10`。 |
| `sdk/python` | 同步和异步 API 有线程、Turn、事件、取消和登录入口。低层 `CodexClient` 启动本地 app-server 子进程，按 JSON-RPC 建立连接，单独的 stdout reader 将响应、通知和服务器请求路由到不同等待者。按 Turn ID 的订阅能处理通知和 Turn 响应的时序。 | 同次进程中的多轮和双向请求更灵活，必须验证消费者并发、订阅取消、早到事件、错误传播和子进程终止。应用层只能在已提供的人机流程内回复服务器请求。`sdk/python/src/openai_codex/client.py:242`、`sdk/python/src/openai_codex/client.py:304`、`sdk/python/src/openai_codex/client.py:650`、`sdk/python/src/openai_codex/client.py:855`、`sdk/python/src/openai_codex/_message_router.py:69`、`sdk/python/src/openai_codex/_message_router.py:258`、`sdk/python/src/openai_codex/async_client.py:1`。 |
| `sdk/python-runtime` | 为 Python SDK 解析并提供平台原生 Codex 包。运行时 wheel 提供入口包路径和二进制路径，构建 hook 生成相应平台标签。代码 API wheel 与运行时的安装验收可各自检查。 | 公共 Python 调用与 native 包资源布局都有版本配合。wheel 可导入只覆盖 Python 层，发布测试还要运行真正的 CLI 和模拟请求。`sdk/python-runtime/src/codex_cli_bin/__init__.py:8`、`sdk/python-runtime/hatch_build.py:8`、`.github/workflows/python-runtime-build.yml:98`、`.github/workflows/sdk.yml:11`。 |

文档与示例另提供结构化输出、流及恢复入口。TypeScript 流测试可以固定 JSONL 串和退出语义，Python 可固定 JSON-RPC 交错响应及生命周期。两条路径都会依赖实际安装产物。`sdk/typescript/README.md:34`、`sdk/typescript/README.md:53`、`sdk/typescript/README.md:98`、`sdk/typescript/tests/runStreamed.test.ts:1`、`sdk/python/examples/README.md:1`、`.github/workflows/sdk.yml:39`。

## 3. 身份、网络和观测基础设施

| 目录 | 该层负责的事实与失败 |
| --- | --- |
| `codex-rs/login`、`codex-rs/aws-auth`、`codex-rs/workload-identity`、`codex-rs/keyring-store`、`codex-rs/secrets` | 登录、令牌生命周期和存储，AWS provider 签名适配、工作负载断言和交换、系统 keyring、秘密载入与清理。服务端另有账户状态、工作区路由及刷新传播。不同认证路径的可用性由配置和 provider 支持决定，公开请求日志适合记录失败类别与操作上下文。`codex-rs/login/src/lib.rs:1`、`codex-rs/aws-auth/src/lib.rs:1`、`codex-rs/workload-identity/README.md:1`、`codex-rs/keyring-store/src/lib.rs:1`、`codex-rs/secrets/src/lib.rs:1`、`codex-rs/app-server/README.md:879`。 |
| `codex-rs/http-client`、`codex-rs/http-headers-helper`、`codex-rs/websocket-client`、`codex-rs/websocket-auth` | URL 校验、网络路由、系统根证书、代理和连接池，辅助请求头及 WebSocket 拨号、认证。App Server 将应用网络策略传给 HTTP 层。OpenAI provider 与后台 API 各自定义上层请求语义。`codex-rs/http-client/README.md:24`、`codex-rs/http-client/README.md:75`、`codex-rs/http-client/README.md:101`、`codex-rs/http-headers-helper/src/lib.rs:1`、`codex-rs/websocket-client/src/dialer.rs:1`、`codex-rs/websocket-auth/src/lib.rs:288`、`codex-rs/app-server/src/application_network.rs:15`。 |
| `codex-rs/backend-client`、`codex-rs/cloud-client`、`codex-rs/cloud-config`、`codex-rs/chatgpt`、`codex-rs/codex-backend-openapi-models` | 任务、限额、账单等后端客户端及 wire 类型，云端线程的读取、继续与 live attach，受管理配置的来源发现、缓存和验证，ChatGPT 后端的 Apps 连接。`cloud-client` 以账户和 origin 为客户端边界，使切换身份能通过重建客户端来隔离。生成模型应按服务数据结构阅读。`codex-rs/backend-client/src/client.rs:1`、`codex-rs/cloud-client/src/lib.rs:120`、`codex-rs/cloud-client/src/lib.rs:296`、`codex-rs/cloud-client/src/lib.rs:410`、`codex-rs/cloud-config/src/lib.rs:6`、`codex-rs/chatgpt/src/lib.rs:1`、`codex-rs/codex-backend-openapi-models/src/lib.rs:1`。 |
| `codex-rs/responses-api-proxy` | 独立代理与转发包，用于在明确配置下接入 Responses 请求及收集诊断。其请求/响应转储能力与应用运行时的常规日志不同，适合受控诊断环境。Nano 可以用离线 stub、合成分片和普通结构化日志覆盖首轮协议测试。`codex-rs/responses-api-proxy/README.md:29`、`codex-rs/responses-api-proxy/README.md:145`。 |
| `codex-rs/otel`、`codex-rs/otel-trace-websocket`、`codex-rs/analytics`、`codex-rs/diagnostics`、`codex-rs/feedback`、`codex-rs/statsig` | App Server 请求 span 记录方法、transport 和客户端，OTel 追踪会话及工具，analytics 汇总 Turn facts 与关键路径，诊断提供进程/gauge 快照，反馈按显式流程收集附件，Statsig 负责实验评估及遥测。公开 UI 的计时、用量与错误分类应来自受观测事实。实验是否启用与采集策略需要各自核对。`codex-rs/app-server/src/app_server_tracing.rs:24`、`codex-rs/otel/README.md:116`、`codex-rs/otel/README.md:293`、`codex-rs/otel-trace-websocket/src/lib.rs:1`、`codex-rs/analytics/src/turn_critical_path.rs:50`、`codex-rs/diagnostics/src/lib.rs:90`、`codex-rs/feedback/src/lib.rs:509`、`codex-rs/statsig/src/lib.rs:29`。 |
| `codex-rs/install-context`、`codex-rs/build-info` | 表达包资源目录、安装来源与构建身份，供运行时定位 helper、错误报告和归档追溯。二进制来源和 CLI 输出的自报版本是不同验证点，可在产物验收中相互比对。`codex-rs/install-context/src/lib.rs:30`、`codex-rs/build-info/src/lib.rs:29`、`codex-rs/build-info/src/lib.rs:131`。 |

## 4. 包构建、源码支持目录和 CI

发布链的典型形态是目标编译与签名 → 标准布局及 metadata → 归档 → 基于该归档组装发行物 → 真实安装或解包 smoke。`scripts/codex_package/targets.py` 区分 target、variant 和输入，`layout.py` 校验布局、平台资源与可执行属性。npm 分平台平台包和上层包装包从规范包归档取源，Python wheel 也有独立阶段。主线提交信息直接涉及缩减包 smoke 工作与 Bazel V8 checkout。这样的优化应以产物可运行约束和支持矩阵为界。`scripts/codex_package/targets.py:19`、`scripts/codex_package/targets.py:55`、`scripts/codex_package/layout.py:13`、`scripts/codex_package/layout.py:95`、`scripts/stage_npm_packages.py:328`、`codex-cli/scripts/build_npm_package.py:232`、`.github/workflows/rust-release-windows.yml:547`。

| 顶层目录 | 子模块及用途 |
| --- | --- |
| `codex-cli` | `bin` 是跨平台 npm 启动包装器，`scripts/build_npm_package.py` 做打包与 SDK staging，另有容器和开发辅助脚本，`tests` 验证 npm 布局和信号/退出。平台包下载与 native 资源选择是接口合同。`codex-cli/package.json:1`、`codex-cli/bin/codex.js:80`、`codex-cli/tests/exit-status.test.mjs:1`、`codex-cli/tests/test_build_npm_package.py:1`。 |
| `sdk` | Python、Python runtime 和 TypeScript 三个独立目录，涵盖公共 API、生成类型、示例、测试、构建与安装入口。详见第 2 节。 |
| `docs` | 本地 15 个根级页面覆盖入门/安装、认证与配置、AGENTS.md、Skill、Slash、exec、执行政策、安全、贡献/许可。部分页面是导航或简明约定。机器协议和 Rust 接入细节常放在 crate README，与用户级文档互补。`docs/getting-started.md:1`、`docs/exec.md:1`、`docs/config.md:1`、`docs/skills.md:1`、`docs/contributing.md:1`。 |
| `.github` | `workflows` 管测试、包签名、构建与发布，以及 SDK、V8 和仓库治理。`actions` 提供可复用步骤，`scripts` 处理平台和归档细节，`codex` 存放自动审查和分类配置，根文件与 issue 模板提供仓库管理入口。CI 有 Rust 快线、平台完整 nextest、Bazel、阻塞汇总和 post-merge，Windows Bazel 分 shard。`.github/workflows/README.md:1`、`.github/workflows/blocking-ci.yml:1`、`.github/workflows/rust-ci.yml:82`、`.github/workflows/bazel.yml:142`、`.github/workflows/sdk.yml:11`。 |
| `scripts` | `codex_package` 负责构建、布局、归档、符号、资源和 smoke fixtures。`install` 有 Shell/PowerShell 安装脚本与测试。`mcp_conformance` 提供协议对照验证。其余脚本包含格式/锁文件/尺寸检查、Bazel 目标枚举、workspace status、模拟 Responses WebSocket、npm/WinGet staging 与调试。`scripts/codex_package/README.md:1`、`scripts/install/test_install_sh.py:1`、`scripts/mcp_conformance/README.md:1`、`scripts/mock_responses_websocket_server.py:1`、`scripts/build_winget_package.py:1`。 |
| `bazel`、`MODULE.bazel`、`.cargo` | Bzlmod、Rust crate 解析和平台工具链，按发布所需定义 package、schema、测试、兼容性、benchmark 与跨平台 helper。`bazel/build-info` 提供构建信息，`extensions` 做发布归档接入，`modules/platforms/toolchains` 定义依赖和目标，`tools` 放构建程序。Cargo 与 Bazel 两路测试矩阵各有覆盖点。`MODULE.bazel:228`、`MODULE.bazel:345`、`bazel/rules/runtime_package.bzl:1`、`bazel/rules/testing/compat/exec_server_compat_test.bzl:1`、`.cargo/config.toml:1`。 |
| `third_party`、`patches` | OpenSSL/SQLite、PowerShell、V8、语音运行时、Wine 等有绑定、来源、工具链或兼容规则，`wezterm` 在快照中有许可证。`patches` 集中固定构建依赖所需更改。CI 区分引擎工具链、运行时和应用包，固定摘要以及签名用来核对产物。`third_party/v8/README.md:1`、`third_party/voice/README.md:1`、`third_party/sqlite/sqlite_build_info.bzl:1`、`patches/BUILD.bazel:1`、`.github/workflows/rust-release-windows.yml:564`。 |
| `tools`、`.vscode` | `argument-comment-lint` 是针对 Rust 参数注释的分析工具，有独立 crate、测试与 CI 接线。`buildifier` 和编辑器 launch/settings 支持格式与本地调试。工具仓需要与自身编译器和目标分开验证。`tools/argument-comment-lint/README.md:1`、`tools/argument-comment-lint/Cargo.toml:1`、`tools/buildifier:1`、`.vscode/launch.json:1`。 |

发布验证值得直接迁移的是「用最终安装介质测试开始到结束的完整路径」。包 smoke 已含公共命令、版本与归档来源一致性、executor 初始化、沙箱边界及通过 Python SDK 驱动打包后的 App Server Code Mode。Windows 流程还在归档阶段比对已签名文件的内容、签名及时间戳。真实 artifact 测试可以暴露开发环境中 helper 或工作目录碰巧正确的问题。`scripts/codex_package/smoke_tests/test_codex_package.py:52`、`scripts/codex_package/smoke_tests/test_codex_package.py:75`、`scripts/codex_package/smoke_tests/test_codex_package.py:370`、`.github/workflows/rust-release-windows.yml:564`、`.github/workflows/rust-release-windows.yml:713`。

## 5. Nano 的可执行采用顺序

Nano 已有 `SessionRuntime.subscribe` 与版本化 journal，执行副作用也分开始、结束和恢复时的待核查状态。利用现有持久事实形成公共投影，可以同时改善终端过程展示与 M4 脚本入口。Nano `src/agent/sessions/runtime.ts:56`、`src/agent/sessions/runtime.ts:401`、`src/agent/sessions/events.ts:120`、`src/agent/sessions/recovery.ts:178`、[M4 脚本入口](../nca-coding-agent-implementation-plan.md#m4--复用工作流增加输入与个性化)。

| 顺序 | 公共合同 | 验收用例 |
| --- | --- | --- |
| **M4 先给 stdin/stdout 一个可靠单任务入口** | `nca exec --json` 消费与 TUI 共用的 runtime 事件，通过投影输出版本、会话/轮次/项目 ID、工具开始/结算、scope 明确的 diff 或引用、唯一终态。按现有路线图保留 `completed/failed/cancelled/action_required` 与 `0/1/130/3`，参数配置错误 `2`。诊断走 stderr，命令退出码作为内部项目事实。 | 以固定 mock 流验证 Unicode 和断行、迟到工具结算、取消、无最终输出、重定向和管道。在同一事件源上比较 TUI 与 JSONL 的终态。 |
| **恢复保留身份与动作边界** | 恢复时载入持久事件，使用同一条目 ID 合并已知事实。UI 活动项可提供当时的最新快照，`action_required` 输出可恢复的会话 ID 并暂停。审批答复与仍有效的待确认请求绑定。 | 中途关 stdout、双开、处于审批或问题时退出、手工继续、旧版本记录恢复，断言执行意图有证据，已有副作用未被重复调用。 |
| **条件成熟时再加本地双向协议** | 取得编辑器联动或常驻多客户端的实际使用需求后，再为初始化、线程读/恢复、Turn 启停、输出增量和审批定义少量双向 RPC。跟踪事件缺口，给客户端规定何时重读快照。 | 独立版本协商、客户端断连/重连、队列满后恢复、重复回复、跨会话和跨连接拒绝、旧客户端忽略新字段。 |
| **分发用最终产物验收** | 在既有 ZIP、npm、普通账户安装和 Linux 包 smoke 中加入该协议入口，覆盖版本、资源、信号、终止与恢复。 | 从干净安装目录运行，不依赖源码目录或 PATH 碰巧提供的 helper。另测旧包升级和只读工作区。 |

Nano 近期维护开销最低的做法是单向事件及安装产物验收。守护进程会引入常驻服务身份、连接权限、日志、更新、资源清理和跨版本状态管理。支持这些能力之前，可以先用有效的 M4 任务、投影响应时间和恢复用例判断是否值得引入。

## 6. 可复核验证记录

本章以源码与现有测试为主。在当前 Windows 环境运行的入口用例如下。

- `node --test codex-cli/tests/exit-status.test.mjs`，通过 1 项，平台跳过 2 项。通过用例模拟 Windows launcher 收到 SIGINT，使子进程完成后仍能报告退出码 17。对应 `codex-cli/tests/exit-status.test.mjs:36`。
- 设置 `CODEX_REPO_ROOT` 和 Python 模块路径后，单独运行 `test_layout.PackageLayoutTest.test_winget_preserves_signed_files_and_voice_hashes`，通过 1 项。整体 `test_layout.py` 在 Windows 运行时有 5 个错误及 1 项平台跳过，错误来自 macOS 目标及非 Windows app-server 布局用例的 POSIX 可执行位校验。它们需要在支持对应文件属性的环境验收。`scripts/codex_package/test_layout.py:97`、`scripts/codex_package/test_layout.py:161`、`scripts/codex_package/test_layout.py:227`、`scripts/codex_package/layout.py:159`。
- Rust 侧从源码核对初始化、native 连接、恢复冲突、长队列和待审批中断测试。本机 `PATH` 无 Cargo/Bazel，本章未构建或执行 Rust 集成测试，也未请求真实模型。参考仓库的源码和配置保持原样。`codex-rs/app-server/src/in_process.rs:1063`、`codex-rs/app-server/src/in_process.rs:1381`、`codex-rs/app-server/tests/suite/v2/thread_resume.rs:553`、`codex-rs/app-server/tests/suite/v2/turn_interrupt.rs:249`。
