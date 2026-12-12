import type { IPatchEvidence } from "./patchEvidence.js";

export type TWriteScope = "workspace" | "host";
export type TInputMode = "none" | "pipe" | "pty";
export type TCodeLanguage = "javascript" | "python";
export type TOutputChannel = "stdout" | "stderr" | "terminal";
export type TJobStatus = "running" | "stopping" | "exited" | "timed_out" | "stopped" |
	"denied" | "unavailable" | "spawn_failed";

interface ILaunchOptions {
	/** 面向用户的操作说明 */
	description: string;
	/** 相对会话根的目录或绝对目录 */
	cwd?: string | undefined;
	/** 返回首份状态前最多等待的毫秒数 */
	yieldTimeMs?: number | undefined;
	/** 从启动成功后计算的进程期限，单位为毫秒 */
	timeoutMs?: number | undefined;
	/** 子进程标准输入形态 */
	inputMode?: TInputMode | undefined;
	/** 请求使用宿主权限的原因 */
	hostReason?: string | undefined;
}

export interface IExecCommandInput extends ILaunchOptions {
	/** 交给 shell 解释的原始命令 */
	command: string;
}

export interface IRunCodeInput extends ILaunchOptions {
	/** 直接处理源码的语言 */
	language: TCodeLanguage;
	/** 由后端写入临时文件的原始源码 */
	source: string;
}

export interface ISessionIdInput {
	/** 本次会话内的作业编号 */
	sessionId: string;
}

export interface IWriteStdinInput extends ISessionIdInput {
	/** 要写入的精确内容，省略或为空时只读取，除非同时关闭输入 */
	chars?: string | undefined;
	/** 上一页的续读字节位置 */
	cursor?: number | undefined;
	/** 等待作业结算，期间新增输出不会提前结束等待 */
	waitForExit?: boolean | undefined;
	/** 等待新增输出或结算的软上限，单位为毫秒 */
	waitMs?: number | undefined;
	/** 关闭管道输入以发送 EOF */
	closeStdin?: boolean | undefined;
}

export interface IExecutionCallContext {
	/** 模型调用标识，用于绑定宿主审批 */
	toolCallId?: string | undefined;
	/** 调用所在轮次的取消信号 */
	abortSignal?: AbortSignal | undefined;
	/** 可信本地重跑保持原有的工作区权限，即使当前会话已获宿主授权 */
	workspaceOnly?: true | undefined;
}

export interface IExecutionFailure {
	/** 无可操作作业或本次操作失败的原因分类 */
	status: "denied" | "unavailable" | "spawn_failed" | "cancelled" | "not_found" | "invalid_input";
	/** 面向调用者的失败说明 */
	message: string;
	/** 可以确认时提供实际使用的权限 */
	scope?: TWriteScope | undefined;
	/** 可以确认时提供操作目标的实际工作目录 */
	cwd?: string | undefined;
	/** 可以确认时提供后端实际使用的 shell 方言 */
	shell?: string | undefined;
}

export interface IExecutionSummary {
	/** 本次会话内的作业编号 */
	sessionId: string;
	/** 提交命令或源码时提供的说明 */
	description: string;
	/** 启动时实际使用的权限 */
	scope: TWriteScope;
	/** 已解析的实际工作目录 */
	cwd: string;
	/** 后端报告的 shell 方言 */
	shell?: string | undefined;
	/** 启动时选择的输入形态 */
	inputMode: TInputMode;
	/** 成功启动的 Unix 时间戳，单位为毫秒 */
	startedAt: number;
	/** 当前进程树状态 */
	status: TJobStatus;
	/** 当前仍可读取的第一个日志字节位置 */
	startCursor: number;
	/** 当前日志末尾的续读字节位置 */
	endCursor: number;
}

export interface IExecutionOutputChunk {
	/** 管道来源或 PTY 合流 */
	channel: TOutputChannel;
	/** 可安全展示的输出文本 */
	text: string;
}

export interface IExecutionOutputPage {
	/** 本页实际开始的字节位置 */
	startCursor: number;
	/** 用于继续读取日志的字节位置 */
	nextCursor: number;
	/** 读取时日志末尾的字节位置 */
	endCursor: number;
	/** 请求位置对应的旧日志已被丢弃 */
	expired: boolean;
	/** 已有更多输出等待下一页读取 */
	truncated: boolean;
	/** 依输出顺序排列的文本 */
	chunks: IExecutionOutputChunk[];
}

export interface IExecutionReport extends IExecutionSummary {
	/** 从启动成功开始计算的执行毫秒数 */
	durationMs: number;
	/** 进程正常交回的退出码，包含非零退出码 */
	exitCode?: number | undefined;
	/** 需要时附加平台错误或终止说明 */
	message?: string | undefined;
	/** 供模型读取的增量输出 */
	output: IExecutionOutputPage;
}

export type TExecutionResult = IExecutionReport | IExecutionFailure;

export type TLaunchAction = {
	/** 由后端启动固定 shell 解释命令 */
	kind: "command";
	/** 原始 shell 命令 */
	command: string;
} | {
	/** 由后端为解释器构造 argv 并管理临时文件 */
	kind: "code";
	/** 后端选择固定解释器的语言名 */
	language: TCodeLanguage;
	/** 直接交给解释器的源码 */
	source: string;
};

export interface ILaunchRequest {
	/** 启动会话时解析出的工作区根 */
	readonly workspaceRoot: string;
	/** 后端已经确认的实际工作目录 */
	readonly cwd: string;
	/** 本次准备使用的权限 */
	readonly scope: TWriteScope;
	/** stdin 和终端模式 */
	readonly inputMode: TInputMode;
	/** 面向用户的操作说明 */
	readonly description: string;
	/** 交给后端实现的操作 */
	readonly action: Readonly<TLaunchAction>;
}

export type TExecutionIntent = {
	/** 实际启动 shell 命令或解释器的工具 */
	readonly tool: "execCommand" | "runCode";
	/** 经工作目录解析及权限确认的启动请求 */
	readonly request: ILaunchRequest;
} | {
	/** 对预检快照应用补丁的工具 */
	readonly tool: "applyPatch";
	/** 经批准的实际写入范围 */
	readonly scope: TWriteScope;
	/** 预检确认的绝对修改目标 */
	readonly paths: readonly string[];
} | {
	/** 修改已有作业输入流的工具 */
	readonly tool: "writeStdin";
	/** 本会话持有的作业编号 */
	readonly jobId: string;
	/** 作业启动时解析的绝对工作目录 */
	readonly cwd: string;
	/** 启动作业使用的权限 */
	readonly scope: TWriteScope;
	/** 指定输入的 UTF-8 字节数，原文不进入持久记录 */
	readonly inputBytes: number;
	/** 输入后是否尝试关闭管道 */
	readonly closeStdin: boolean;
} | {
	/** 由工具发起的显式作业回收 */
	readonly tool: "stopExecution";
	/** 本会话持有的作业编号 */
	readonly jobId: string;
	/** 作业启动时解析的绝对工作目录 */
	readonly cwd: string;
	/** 启动作业使用的权限 */
	readonly scope: TWriteScope;
};

export interface IRecordedInputResult {
	/** 后端确认的输入结果，允许只完成两步中的一步 */
	readonly status: "ok" | IExecutionFailure["status"];
	/** 后端是否确认写入所指定的 stdin 内容 */
	readonly wrote: boolean;
	/** 后端是否确认关闭 stdin */
	readonly closed: boolean;
	/** 已知的输入失败原因 */
	readonly message?: string | undefined;
}

export type TRecordedExecutionResult = TExecutionResult | TApplyPatchResult | IRecordedInputResult;

export interface IRecordedExecution {
	/**
	 * 报告已确认的后端结果，持久化异常由记录器处理
	 * @param result 可信工具边界收到的操作结果
	 */
	finish(result: TRecordedExecutionResult): void;
	/**
	 * 报告进程树结算，持久化异常由记录器处理
	 * @param report 作业结束后的状态、日志与退出码
	 */
	settle(report: IExecutionReport): void;
}

/**
 * 在派发副作用前同步记录意图，抛错时本次操作不再派发
 * @param intent 解析真实目标且通过权限检查后的操作
 * @param context 原始调用标识，用于关联轮次和工具
 */
export type TExecutionRecorder =
	(intent: TExecutionIntent, context: IExecutionCallContext | undefined) => IRecordedExecution | undefined;

export interface IJobRunOptions {
	/** 交回作业之前允许等待的毫秒数 */
	yieldTimeMs?: number | undefined;
	/** 进程启动成功后允许执行的毫秒数 */
	timeoutMs?: number | undefined;
	/** 交回作业之前由当前调用持有的取消信号 */
	signal?: AbortSignal | undefined;
	/** 发起启动的模型工具调用上下文 */
	context?: IExecutionCallContext | undefined;
}

export type TBackendExit = {
	/** 进程结束并且后端已经排空输出 */
	status: "exited";
	/** 目标程序真实退出码 */
	exitCode: number;
} | {
	/** 后端确认的权限、初始化或执行故障 */
	status: "denied" | "unavailable" | "spawn_failed";
	/** 平台故障详情 */
	message: string;
};

export type TTerminalEvent = {
	/** 终端组件可直接解释的 VT 字节 */
	readonly type: "output";
	/** 未经文本过滤的终端数据 */
	readonly bytes: Uint8Array;
} | {
	/** 作业退出或授权撤回时关闭此输入和输出连接 */
	readonly type: "closed";
};

/** 只交给可信终端控制器的单个作业连接 */
export interface IExecutionTerminal {
	/**
	 * 向该 PTY 写入实际键盘输入或终端协议回应
	 * @param data 终端字符或已编码的原始字节
	 * @param lifetime 界面暂时屏蔽输入时可取消已排队的字节
	 */
	write(data: string | Uint8Array, lifetime?: AbortSignal): Promise<void>;
	/**
	 * 将可用终端区域的尺寸送给正在运行的 PTY
	 * @param columns 字符列数
	 * @param rows 字符行数
	 */
	resize(columns: number, rows: number): Promise<void>;
	/** 结束本次显示连接，使旧界面的输入立即失效 */
	detach(): void;
}

export interface IRunningProcess {
	/** 收到最后的输出并确认进程树退出后结算 */
	exited: Promise<TBackendExit>;
	/**
	 * 写入仍处于打开状态的标准输入
	 * @param chars 原始输入字符
	 * @param signal 轮次取消、作业终止或权限收回时失效
	 */
	writeStdin(chars: string, signal: AbortSignal): Promise<void>;
	/**
	 * 关闭管道输入并发送 EOF
	 * @param signal 当前输入操作可用的期限
	 */
	closeStdin(signal: AbortSignal): Promise<void>;
	/**
	 * 向伪终端无损传送实际用户输入或协议回应
	 * @param data 已编码的字符或字节
	 * @param signal 当前终端连接的有效期
	 */
	writeTerminal?(data: string | Uint8Array, signal: AbortSignal): Promise<void>;
	/**
	 * 调整已启动的伪终端
	 * @param columns 字符列数
	 * @param rows 字符行数
	 * @param signal 当前终端连接的有效期
	 */
	resizeTerminal?(columns: number, rows: number, signal: AbortSignal): Promise<void>;
	/** 请求终止并等待确认进程树退出 */
	stop(): Promise<void>;
}

export type TBackendStart = IExecutionFailure | {
	/** 后端确认已经启动目标程序 */
	status: "started";
	/** 后端实际使用的 shell 方言 */
	shell?: string | undefined;
	/** 管理受控进程树的句柄 */
	process: IRunningProcess;
};

export interface ICommandBackend {
	/**
	 * 确认实际 cwd 后启动命令或解释器，失败时分类并释放已创建的资源
	 * @param request 已解析且授权的启动请求
	 * @param onOutput 在最后一批输出前同步接收新字节的回调
	 * @param signal 启动取消信号，后端应尽快中断尚未完成的启动
	 */
	start(
		request: ILaunchRequest,
		onOutput: (channel: TOutputChannel, bytes: Uint8Array) => void,
		signal: AbortSignal,
	): Promise<TBackendStart>;
}

export interface IListFilesInput {
	/** 目录名称，省略时从工作区根开始 */
	directory?: string | undefined;
	/** 后端给出的续页位置 */
	cursor?: string | undefined;
	/** 单页目录项上限，默认 50 */
	limit?: number | undefined;
}

export interface IFindFilesInput extends IListFilesInput {
	/** 以搜索目录为基准的路径 glob，省略时包含全部候选 */
	glob?: string | undefined;
}

export interface IReadFileInput {
	/** 要读取的文件路径 */
	path: string;
	/** 从 1 开始的行号 */
	startLine?: number | undefined;
	/** 首行的起始 Unicode 码点列，从 1 开始 */
	startColumn?: number | undefined;
	/** 单页最多读取的行数，默认 100 */
	maxLines?: number | undefined;
}

export interface ISearchFilesInput extends IFindFilesInput {
	/** 区分大小写的字面量文本 */
	query: string;
	/** 返回命中行或仅返回去重后的文件名 */
	mode?: "lines" | "files" | undefined;
	/** 命中行前后各自包含的行数，最多 5 行 */
	contextLines?: number | undefined;
	/** 单页匹配数上限，默认 20 */
	limit?: number | undefined;
}

export interface IApplyPatchInput {
	/** 原始补丁文本，包含目标与修改上下文 */
	patch: string;
	/** 请求工作区外写入或宿主执行的理由 */
	hostReason?: string | undefined;
}

interface IFileEntry {
	/** 后端确认的目录项路径 */
	path: string;
	/** 条目类型 */
	type: "file" | "directory" | "symlink" | "other";
}

interface IFileLine {
	/** 从 1 开始的文件行号 */
	line: number;
	/** 分片起始码点列，从 1 开始 */
	startColumn?: number;
	/** 分片末尾码点列，含该列 */
	endColumn?: number;
	/** 此行的文本内容 */
	text: string;
}

interface IFileMatch extends IFileLine {
	/** 命中行之前的有界文本 */
	before?: IFileLine[];
	/** 命中行之后的有界文本 */
	after?: IFileLine[];
	/** 命中项所在的已解析文件路径 */
	path: string;
}

export type TListFilesResult = IExecutionFailure | {
	/** 目录枚举完成 */
	status: "ok";
	/** 枚举范围的实际目录 */
	directory: string;
	/** 本页目录项 */
	entries: IFileEntry[];
	/** 有后续目录项时提供的游标 */
	nextCursor?: string | undefined;
};

export interface IReadFileVersion {
	/** 读取句柄确认的真实绝对路径 */
	readonly path: string;
	/** 同一对象全部原始字节的 SHA-256 */
	readonly digest: string;
}

export type TReadFileResult = IExecutionFailure | {
	/** 文本读取完成 */
	status: "ok";
	/** 文件的实际路径 */
	path: string;
	/** 经同一读取句柄核对的全文件 SHA-256，部分读取不能作为版本 */
	version?: string;
	/** 是否具备可用于写入前核对的全文件摘要 */
	versionCoverage?: "full" | "partial";
	/** 各行及其来源行号 */
	lines: IFileLine[];
	/** 当前行还有剩余文本时，下一段的起始码点列 */
	nextColumn?: number;
	/** 未读完当前范围的原因 */
	truncatedBy?: "bytes" | "budget";
	/** 有后续内容时提供的行号 */
	nextLine?: number | undefined;
} | {
	/** 文件可访问且已识别为二进制 */
	status: "binary";
	/** 文件的实际路径 */
	path: string;
	/** 识别出的文件类型 */
	fileType: string;
	/** 无法按文本解析的原因 */
	message: string;
};

export interface IFileQueryPage {
	/** 本页查询已完成 */
	status: "ok";
	/** 搜索范围的实际目录 */
	directory: string;
	/** 本页略过对象的分类计数 */
	skipped?: Partial<Record<"binary" | "unreadable" | "unsupported" | "filtered" | "longLine", number>>;
	/** 实际采用的路径来源，Git 自动排除未跟踪且被忽略的文件 */
	source?: "git" | "directory";
	/** 本页提前结束的原因 */
	truncatedBy?: "limit" | "bytes";
	/** 存在被截短的命中行或上下文 */
	clipped?: true;
	/** 存在后续匹配时提供的游标 */
	nextCursor?: string | undefined;
}

export type TFindFilesResult = IExecutionFailure | IFileQueryPage & {
	/** 可直接传入 readFile 的文件绝对路径 */
	files: string[];
};

export type TSearchFilesResult = IExecutionFailure | IFileQueryPage & {
	/** 本页字面量匹配，仅文件名模式下为空 */
	matches: IFileMatch[];
	/** 仅文件名模式下的去重路径 */
	files?: string[];
};

export type TPatchReason = "read_changed" | "changed" | "not_found" | "already_exists" | "ambiguous" | "context" |
	"binary" | "denied" | "cancelled" | "unconfirmed" | "invalid";

export interface IPatchConflict {
	/** 发生冲突的实际目标路径 */
	path: string;
	/** 快照已改变或补丁上下文不匹配等原因 */
	message: string;
	/** 冲突发生在整批预检还是实际写入 */
	phase?: "preflight" | "commit" | undefined;
	/** 用于区分重读、补充上下文和放弃写入的失败原因 */
	reason?: TPatchReason | undefined;
	/** 模型重试前需要执行的核对 */
	hint?: string | undefined;
	/** 当前文件中发生冲突的补丁段序号，从 1 开始 */
	hunk?: number | undefined;
	/** 模型读到或预检确认的文件摘要 */
	expectedDigest?: string | undefined;
	/** 实际核对时观察到的文件摘要 */
	actualDigest?: string | undefined;
}

export type TApplyPatchResult = IExecutionFailure | {
	/** 没有冲突时为 applied，存在冲突时保留已经生效的变更 */
	status: "applied" | "conflict";
	/** 已发生变更的实际路径 */
	applied: string[];
	/** 写入前或执行期间发现的冲突 */
	conflicts: IPatchConflict[];
	/** 已确认没有写入的路径，包含因整批预检失败而跳过的目标 */
	unapplied?: string[] | undefined;
	/** 无法确定最终状态的路径，重试前应先核实 */
	uncertain?: string[] | undefined;
	/** 同一操作已完成部分的有界真实差异 */
	evidence?: readonly IPatchEvidence[] | undefined;
};

interface IResolvedFileRequest {
	/** 会话根，作为解析及检查的基准 */
	readonly workspaceRoot: string;
	/** 后端已确认的实际目录或文件路径 */
	readonly path: string;
}

export type TPreparedPatch = IExecutionFailure | {
	/** 补丁目标和初始上下文已验证，尚未写入 */
	status: "prepared";
	/** 校验后的实际目标路径，供会话检查写入范围和生成审批内容 */
	paths: readonly string[];
	/**
	 * 执行绑定到此次准备结果的补丁，确认实际打开的目标和上下文后才写入
	 * 已有部分写入时返回可核对的变更和冲突，即使操作后来取消
	 * @param scope 本次获准使用的实际权限
	 * @param signal 当前写入请求的取消信号
	 */
	apply(scope: TWriteScope, signal: AbortSignal): Promise<TApplyPatchResult>;
};

export interface IFileBackend {
	/** 仅真实磁盘后端允许查询本地 Git 工作树 */
	readonly supportsGit?: boolean;
	/**
	 * 按路径筛选候选，不提前读取正文
	 * @param request 已解析的目录、路径过滤和续页条件
	 * @param signal 关闭查询时停止枚举
	 */
	findFiles?(request: IResolvedFileRequest & IFindFilesInput, signal: AbortSignal): Promise<TFindFilesResult>;
	/**
	 * 枚举目录，操作时确认实际打开的对象
	 * @param request 已解析目标和分页条件
	 * @param signal 当前读取请求的取消信号
	 */
	listFiles(request: IResolvedFileRequest & IListFilesInput, signal: AbortSignal): Promise<TListFilesResult>;
	/**
	 * 确认并读取实际打开的文件
	 * @param request 已解析目标和行号范围
	 * @param signal 当前读取请求的取消信号
	 * @param pageLimit 当前步骤允许返回的文本码点数
	 */
	readFile(
		request: IResolvedFileRequest & IReadFileInput, signal: AbortSignal, pageLimit?: number,
	): Promise<TReadFileResult>;
	/**
	 * 在实际打开的目录里按字面量搜索
	 * @param request 已解析目标、查询文本和分页条件
	 * @param signal 当前读取请求的取消信号
	 */
	searchFiles(request: IResolvedFileRequest & ISearchFilesInput, signal: AbortSignal): Promise<TSearchFilesResult>;
	/**
	 * 解析补丁、检查所有目标并保留用于写前复验的快照
	 * @param workspaceRoot 会话启动时确认的工作区根
	 * @param patch 原始补丁文本
	 * @param signal 当前准备请求的取消信号
	 * @param versions 按实际路径记录的最近一次模型读取版本
	 */
	preparePatch(
		workspaceRoot: string, patch: string, signal: AbortSignal, versions?: ReadonlyMap<string, string>,
	): Promise<TPreparedPatch>;
}

export interface IResolvePathRequest {
	/** 启动时确定的工作区根 */
	readonly workspaceRoot: string;
	/** 保留用于识别设备、重解析或相对路径语义的原始参数 */
	readonly path: string;
	/** 预期目标类型 */
	readonly type: "directory" | "file";
}

export type TResolvedPath = IExecutionFailure | {
	/** 目标类型及实际路径已经核验 */
	status: "resolved";
	/** 供执行及授权使用的绝对真实路径 */
	path: string;
};

export interface IExecutionBackend {
	/** 管理受控子进程的后端 */
	readonly commands: ICommandBackend;
	/** 管理结构化文件操作的后端 */
	readonly files: IFileBackend;
	/** 当前入口显式关闭 PTY 时应在申请宿主权限前拒绝启动 */
	readonly terminalAvailable?: boolean;
	/**
	 * 以会话根解析相对路径，检查实际类型并拒绝不支持的路径或卷
	 * @param request 会话根、原始路径和预期类型
	 * @param signal 当前解析请求的取消信号
	 */
	resolvePath(request: IResolvePathRequest, signal: AbortSignal): Promise<TResolvedPath>;
}
