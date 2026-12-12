import { once } from "node:events";
import { isAbsolute, parse, relative, sep } from "node:path";

import { ExecutionJobs } from "./jobs.js";
import { applyPatchVersions } from "./patchResult.js";
import type {
	IApplyPatchInput,
	IExecCommandInput,
	IExecutionBackend,
	IExecutionCallContext,
	IExecutionFailure,
	IExecutionSummary,
	IExecutionTerminal,
	IFindFilesInput,
	ILaunchRequest,
	IListFilesInput,
	IReadFileInput,
	IReadFileVersion,
	IRecordedExecution,
	IRunCodeInput,
	ISearchFilesInput,
	ISessionIdInput,
	IWriteStdinInput,
	TApplyPatchResult,
	TExecutionRecorder,
	TExecutionResult,
	TFindFilesResult,
	TLaunchAction,
	TListFilesResult,
	TReadFileResult,
	TResolvedPath,
	TSearchFilesResult,
	TTerminalEvent,
	TWriteScope,
} from "./types.js";

type THostAction = {
	/** 启动受控的宿主进程 */
	readonly kind: "launch";
	/** 解析并冻结的启动请求 */
	readonly request: ILaunchRequest;
} | {
	/** 对已有宿主作业执行一次写入或 EOF */
	readonly kind: "input";
	/** 对应作业的唯一编号和启动信息 */
	readonly job: Readonly<IExecutionSummary>;
	/** 将写入的原始内容 */
	readonly chars: string;
	/** 是否同时关闭输入 */
	readonly closeStdin: boolean;
} | {
	/** 通过后端执行通过预检的补丁 */
	readonly kind: "patch";
	/** 拟应用的原始补丁 */
	readonly patch: string;
	/** 已解析的修改目标 */
	readonly paths: readonly string[];
};

export interface IHostApproval {
	/** 需要宿主权限的不可变操作 */
	readonly action: Readonly<THostAction>;
	/** 宿主权限请求理由 */
	readonly reason: string;
	/** 对应的模型工具调用编号 */
	readonly toolCallId?: string | undefined;
}

type THostDecision = "once" | "session" | "deny";
type TApprovalOutcome = THostDecision | "cancelled";

/**
 * 由可信调用者为当前操作作出宿主权限决定
 * @param request 供用户查看的操作、目标与理由
 * @param signal 轮次结束、权限撤销或会话关闭时失效
 */
export type THostApprover = (request: IHostApproval, signal: AbortSignal) => Promise<THostDecision>;

export interface IExecutionSessionOptions {
	/** CLI 启动时确认的绝对真实工作区根 */
	workspaceRoot: string;
	/** 用户在启动时选择的写入范围，省略时使用工作区权限 */
	initialScope?: TWriteScope;
	/** 本机或测试后端，省略时不对模型公开本地执行工具 */
	backend?: IExecutionBackend;
	/** 独立的宿主审批入口 */
	approveHost?: THostApprover;
	/** 在已确认的副作用边界同步写入会话意图 */
	recordExecution?: TExecutionRecorder;
	/** 在文件或作业可能产生副作用之前核对当前操作模式 */
	allowsMutation?: () => boolean;
	/** 当前日志中已交给模型的真实文件版本 */
	readVersions?: ReadonlyMap<string, string>;
}

interface IExecutionState {
	/** 受控进程与文件操作的后端 */
	backend: IExecutionBackend;
	/** 属于本次会话的作业集合 */
	jobs: ExecutionJobs;
}

type TBackendOperation<TResult> = (state: IExecutionState, signal: AbortSignal) => Promise<TResult>;
type TReadOperation<TResult> = (backend: IExecutionBackend, path: string, signal: AbortSignal) => Promise<TResult>;

/** 上游取消后不继续等待审批提供者 */
function cancelledApproval(): TApprovalOutcome {
	return "cancelled";
}

/**
 * 等待审批，确保撤销或取消后即使审批提供者迟到也不能放行
 * @param approval 排队中或已经显示的审批
 * @param signal 审批权限仍有效的信号
 */
async function waitForApproval(approval: Promise<TApprovalOutcome>, signal: AbortSignal): Promise<TApprovalOutcome> {
	if (signal.aborted) {
		return Promise.race([Promise.resolve<TApprovalOutcome>("cancelled"), approval]);
	}

	const listener: AbortController = new AbortController();
	try {
		const interrupted: Promise<TApprovalOutcome> = once(signal, "abort", { signal: listener.signal })
			.then(cancelledApproval);
		return await Promise.race([approval, interrupted]);
	} finally {
		listener.abort();
	}
}

/** 把已完成的审批从队列头移除，审批失败时同样让后续请求继续 */
function advanceApprovals(): void {}

/** 创建本次调用取消时的统一结果 */
function cancelled(): IExecutionFailure {
	return { status: "cancelled", message: "操作已取消。" };
}

/** 创建缺少执行后端时的统一结果 */
function unavailable(): IExecutionFailure {
	return { status: "unavailable", message: "当前会话没有可用的本地执行后端。" };
}

/**
 * 检查路径是否自带实际卷根，排除 Windows 依赖当前盘符的根相对路径
 * @param path CLI 或后端确认的目标
 */
function isFullyQualified(path: string): boolean {
	return isAbsolute(path) && (sep !== "\\" || parse(path).root.length > 1);
}

/**
 * 检查后端确认的实际目标是否位于工作区内
 * @param root 会话开始时固定的工作区根
 * @param target 已解析的绝对目标
 */
function isWithin(root: string, target: string): boolean {
	const subpath: string = relative(root, target);
	return !isAbsolute(subpath) && subpath !== ".." && !subpath.startsWith(`..${sep}`);
}

export class ExecutionSession {
	readonly #root: string;
	readonly #state: IExecutionState | undefined;
	readonly #approveHost: THostApprover | undefined;
	readonly #recordExecution: TExecutionRecorder | undefined;
	readonly #allowsMutation: (() => boolean) | undefined;
	readonly #lifetime: AbortController = new AbortController();
	readonly #operations: Set<Promise<unknown>> = new Set();
	readonly #readVersions: Map<string, string>;
	#host: AbortController = new AbortController();
	#approvals: Promise<void> = Promise.resolve();
	#scope: TWriteScope;

	/**
	 * 建立执行会话，保存启动时已经解析的工作区
	 * @param options 启动范围、执行后端及可信审批入口
	 */
	public constructor(options: IExecutionSessionOptions) {
		if (!isFullyQualified(options.workspaceRoot)) {
			throw new Error("执行会话需要已解析的绝对工作区路径。");
		}

		this.#root = options.workspaceRoot;
		this.#scope = options.initialScope ?? "workspace";
		this.#approveHost = options.approveHost;
		this.#recordExecution = options.recordExecution;
		this.#allowsMutation = options.allowsMutation;
		this.#readVersions = new Map(options.readVersions);
		const backend: IExecutionBackend | undefined = options.backend;
		this.#state = backend === undefined ? undefined : {
			backend, jobs: new ExecutionJobs(backend.commands, this.#recordExecution),
		};
	}

	/** 返回启动时固定的工作区根 */
	public get workspaceRoot(): string {
		return this.#root;
	}

	/** 返回当前会话的默认写入范围 */
	public get scope(): TWriteScope {
		return this.#scope;
	}

	/** 仅为真实磁盘后端绑定工作树审阅目录，内存评估不能访问宿主 Git */
	public get gitWorkspace(): string | undefined {
		return this.#state?.backend.files.supportsGit === true ? this.#root : undefined;
	}

	/** 判断本会话是否可以提供本地工具 */
	public get available(): boolean {
		return this.#state !== undefined && !this.#lifetime.signal.aborted;
	}

	/** 判断是否有在途本地调用或仍可能改变工作区的作业 */
	public get hasActiveWork(): boolean {
		if (this.#operations.size > 0) {
			return true;
		}

		for (const job of this.listExecutions()) {
			if (job.status === "running" || job.status === "stopping") {
				return true;
			}
		}

		return false;
	}

	/** 返回只读模式下的一致拒绝原因 */
	#mutationDenied(): IExecutionFailure {
		return { status: "denied", message: "当前会话只允许只读操作。" };
	}

	/**
	 * 合并生命周期和单次调用的取消信号
	 * @param context 工具调用上下文
	 * @param extra 需要一起撤销的宿主权限信号
	 */
	#signal(context?: IExecutionCallContext, extra?: AbortSignal): AbortSignal {
		const signals: AbortSignal[] = [this.#lifetime.signal];
		if (context?.abortSignal !== undefined) {
			signals.push(context.abortSignal);
		}

		if (extra !== undefined) {
			signals.push(extra);
		}

		return AbortSignal.any(signals);
	}

	/**
	 * 在会话生命周期内执行后端调用，关闭时等待已登记操作收尾
	 * @param context 工具调用上下文
	 * @param work 需要执行的后端逻辑
	 * @param extra 可随调用一起撤销的宿主权限信号
	 */
	async #withBackend<TResult>(
		context: IExecutionCallContext | undefined,
		work: TBackendOperation<TResult>,
		extra?: AbortSignal,
	): Promise<TResult | IExecutionFailure> {
		const state: IExecutionState | undefined = this.#state;
		if (state === undefined) {
			return unavailable();
		}

		const signal: AbortSignal = this.#signal(context, extra);
		/** 后端异常转成工具结果，避免将单次故障误报为模型请求失败 */
		const execute: () => Promise<TResult | IExecutionFailure> = async (): Promise<TResult | IExecutionFailure> => {
			try {
				signal.throwIfAborted();
				return await work(state, signal);
			} catch (error) {
				return signal.aborted ? cancelled() : {
					status: "spawn_failed",
					message: error instanceof Error ? error.message : "本地操作失败。",
				};
			}
		};

		const operation: Promise<TResult | IExecutionFailure> = Promise.resolve().then(execute);
		this.#operations.add(operation);
		try {
			return await operation;
		} finally {
			this.#operations.delete(operation);
		}
	}

	/**
	 * 对宿主请求逐个审批，同一请求只消费一次决定
	 * @param action 已绑定的操作内容
	 * @param reason 操作理由
	 * @param context 当前工具调用
	 * @param signal 权限版本及会话、轮次仍然有效的信号
	 */
	async #authorizeHost(
		action: Readonly<THostAction>,
		reason: string,
		context: IExecutionCallContext | undefined,
		signal: AbortSignal,
	): Promise<IExecutionFailure | undefined> {
		signal.throwIfAborted();
		if (this.#scope === "host") {
			return undefined;
		}

		const approveHost: THostApprover | undefined = this.#approveHost;
		if (approveHost === undefined) {
			return { status: "denied", message: "此操作需要用户授予宿主权限。" };
		}

		const request: IHostApproval = Object.freeze({ action, reason, toolCallId: context?.toolCallId });
		/** 前一个决定结算后再展示本次请求，重新检查是否已获会话授权 */
		const decide: () => Promise<TApprovalOutcome> = async (): Promise<TApprovalOutcome> => {
			if (signal.aborted) {
				return "cancelled";
			}

			if (this.#scope === "host") {
				return "once";
			}

			const result: TApprovalOutcome = await waitForApproval(approveHost(request, signal), signal);
			signal.throwIfAborted();
			if (result === "session") {
				this.#scope = "host";
			}

			return result;
		};

		const approval: Promise<TApprovalOutcome> = this.#approvals.then(decide);
		this.#approvals = approval.then(advanceApprovals, advanceApprovals);
		const result: TApprovalOutcome = await waitForApproval(approval, signal);
		if (signal.aborted || result === "cancelled") {
			return cancelled();
		}

		if (result !== "once" && result !== "session") {
			return { status: "denied", message: "用户未授权此次宿主操作。" };
		}

		return undefined;
	}

	/**
	 * 确认实际路径，委托后端识别设备路径、重解析点和不支持的卷
	 * @param backend 本次会话绑定的执行后端
	 * @param path 工具提供的原始路径
	 * @param type 目标的预期类型
	 * @param signal 当前操作的取消信号
	 */
	async #resolvePath(
		backend: IExecutionBackend,
		path: string,
		type: "directory" | "file",
		signal: AbortSignal,
	): Promise<TResolvedPath> {
		const result: TResolvedPath = await backend.resolvePath({ workspaceRoot: this.#root, path, type }, signal);
		signal.throwIfAborted();
		if (result.status === "resolved" && !isFullyQualified(result.path)) {
			return { status: "unavailable", message: "后端无法确认目标的绝对路径。" };
		}

		return result;
	}

	/**
	 * 解析 cwd、批准权限并把命令或解释器交给作业管理器
	 * @param input 工具请求上的时限、输入形态和权限信息
	 * @param action 原始命令或源码
	 * @param context 工具调用上下文
	 */
	#launch(
		input: IExecCommandInput | IRunCodeInput,
		action: TLaunchAction,
		context?: IExecutionCallContext,
	): Promise<TExecutionResult> {
		const inputMode: ILaunchRequest["inputMode"] = input.inputMode ?? "none";
		const scope: TWriteScope = inputMode === "pty" || input.hostReason !== undefined ? "host"
			: context?.workspaceOnly === true ? "workspace" : this.#scope;
		const { cwd, description, hostReason, yieldTimeMs, timeoutMs }: IExecCommandInput | IRunCodeInput = input;
		/**
		 * 绑定实际 cwd 与内容后再等待授权
		 * @param state 负责路径解析和启动的后端及作业集合
		 * @param signal 随轮次或权限状态失效的信号
		 */
		const start: TBackendOperation<TExecutionResult> = async (
			state: IExecutionState, signal: AbortSignal,
		): Promise<TExecutionResult> => {
			if (inputMode === "pty" && state.backend.terminalAvailable === false) {
				return { status: "unavailable", message: "当前入口未开放 PTY 交互。" };
			}

			const resolved: TResolvedPath = await this.#resolvePath(state.backend, cwd ?? ".", "directory", signal);
			if (resolved.status !== "resolved") {
				return resolved;
			}

			const request: ILaunchRequest = Object.freeze({
				workspaceRoot: this.#root, cwd: resolved.path, scope, inputMode, description,
				action: Object.freeze(action),
			});
			if (scope === "host") {
				const failure: IExecutionFailure | undefined = await this.#authorizeHost(
					Object.freeze({ kind: "launch", request }), hostReason ?? "启动需要宿主权限的作业。",
					context, signal,
				);
				if (failure !== undefined) {
					return { ...failure, scope, cwd: resolved.path };
				}
			}

			signal.throwIfAborted();
			return state.jobs.run(request, { yieldTimeMs, timeoutMs, signal, context });
		};

		return this.#withBackend(context, start, scope === "host" ? this.#host.signal : undefined);
	}

	/**
	 * 启动 shell 命令并返回本次等待窗口内的结果
	 * @param input 命令及启动选项
	 * @param context 工具调用上下文
	 */
	public execCommand(input: IExecCommandInput, context?: IExecutionCallContext): Promise<TExecutionResult> {
		return this.#allowsMutation?.() === false ? Promise.resolve(this.#mutationDenied()) :
				this.#launch(input, { kind: "command", command: input.command }, context);
	}

	/**
	 * 请求后端用指定语言的解释器执行源码
	 * @param input 源码和启动选项
	 * @param context 工具调用上下文
	 */
	public runCode(input: IRunCodeInput, context?: IExecutionCallContext): Promise<TExecutionResult> {
		return this.#allowsMutation?.() === false ? Promise.resolve(this.#mutationDenied()) :
				this.#launch(input, { kind: "code", language: input.language, source: input.source }, context);
	}

	/**
	 * 续读日志、写入原始输入或关闭管道 stdin
	 * @param input 作业编号、输入内容和分页参数
	 * @param context 工具调用上下文
	 */
	public writeStdin(input: IWriteStdinInput, context?: IExecutionCallContext): Promise<TExecutionResult> {
		if (this.#allowsMutation?.() === false) {
			return Promise.resolve(this.#mutationDenied());
		}

		const hostSignal: AbortSignal = this.#host.signal;
		const request: IWriteStdinInput = { ...input };
		/**
		 * 只有会改变宿主作业输入的请求需要额外授权
		 * @param state 当前工作区绑定的后端和作业集合
		 * @param signal 输入或读取操作的取消信号
		 */
		const write: TBackendOperation<TExecutionResult> = async (
			state: IExecutionState, signal: AbortSignal,
		): Promise<TExecutionResult> => {
			const { sessionId, chars = "", closeStdin = false }: IWriteStdinInput = request;
			const job: IExecutionSummary | undefined = state.jobs.getActiveJob(sessionId);
			if (job?.scope !== "host" || (chars === "" && !closeStdin)) {
				return state.jobs.writeStdin(request, signal, context);
			}

			if (job.status !== "running" || job.inputMode === "none" || (closeStdin && job.inputMode !== "pipe")) {
				return { status: "invalid_input", message: "当前作业不接受此输入操作。" };
			}

			const writeSignal: AbortSignal = AbortSignal.any([signal, hostSignal]);
			const failure: IExecutionFailure | undefined = await this.#authorizeHost(
				Object.freeze({ kind: "input", job: Object.freeze(job), chars, closeStdin }),
				"向宿主作业写入输入或关闭管道。", context, writeSignal,
			);
			return failure ?? state.jobs.writeStdin(request, writeSignal, context);
		};

		return this.#withBackend(context, write);
	}

	/** 列出当前会话的活跃及近期结束作业 */
	public listExecutions(): IExecutionSummary[] {
		return this.available ? (this.#state?.jobs.list() ?? []) : [];
	}

	/**
	 * 只由可信界面连接已经授权并且仍在运行的宿主终端
	 * @param sessionId 界面选定的当前会话作业
	 * @param receive 只送入嵌入终端组件的原始数据回调
	 */
	public attachTerminal(sessionId: string, receive: (event: TTerminalEvent) => void): IExecutionTerminal | undefined {
		return this.available && this.#allowsMutation?.() !== false
			? this.#state?.jobs.attachTerminal(sessionId, receive, this.#host.signal) : undefined;
	}

	/**
	 * 请求终止已知的进程树，返回当前回收状态
	 * @param input 作业编号
	 * @param context 工具调用上下文
	 */
	public stopExecution(input: ISessionIdInput, context?: IExecutionCallContext): TExecutionResult {
		if (context !== undefined && this.#allowsMutation?.() === false) {
			return this.#mutationDenied();
		}

		if (this.#lifetime.signal.aborted || context?.abortSignal?.aborted === true) {
			return cancelled();
		}

		return this.#state?.jobs.stop(input.sessionId, context) ?? unavailable();
	}

	/**
	 * 以会话根解析读取目标并委托只读操作
	 * @param path 工具提供的原始路径
	 * @param type 目标类型
	 * @param context 工具调用上下文
	 * @param read 在实际目标上执行的后端操作
	 */
	#read<TResult>(
		path: string,
		type: "directory" | "file",
		context: IExecutionCallContext | undefined,
		read: TReadOperation<TResult>,
	): Promise<TResult | IExecutionFailure> {
		/**
		 * 启动读取前再次确认当前轮次，实际对象由读取后端核验
		 * @param state 提供路径解析与读取的后端
		 * @param signal 当前读取操作的生命周期
		 */
		const resolveAndRead: TBackendOperation<TResult | IExecutionFailure> = async (
			state: IExecutionState, signal: AbortSignal,
		): Promise<TResult | IExecutionFailure> => {
			const target: TResolvedPath = await this.#resolvePath(state.backend, path, type, signal);
			signal.throwIfAborted();
			return target.status === "resolved" ? read(state.backend, target.path, signal) : target;
		};

		return this.#withBackend(context, resolveAndRead);
	}

	/**
	 * 枚举实际目录，可以用后端游标继续读取
	 * @param input 目录及分页参数
	 * @param context 工具调用上下文
	 */
	public listFiles(input: IListFilesInput, context?: IExecutionCallContext): Promise<TListFilesResult> {
		const { directory, cursor, limit = 50 }: IListFilesInput = input;
		/**
		 * 将规范目录和有界分页条件交给后端
		 * @param backend 已启用的后端
		 * @param path 实际目录路径
		 * @param signal 读取取消信号
		 */
		const list: TReadOperation<TListFilesResult> = (
			backend: IExecutionBackend, path: string, signal: AbortSignal,
		): Promise<TListFilesResult> =>
			backend.files.listFiles({ workspaceRoot: this.#root, path, cursor, limit }, signal);
		return this.#read(directory ?? ".", "directory", context, list);
	}

	/**
	 * 按目录和路径 glob 查找文件
	 * @param input 目录、过滤和分页参数
	 * @param context 工具调用上下文
	 */
	public findFiles(input: IFindFilesInput, context?: IExecutionCallContext): Promise<TFindFilesResult> {
		const backendRoot: string = this.#root;
		/**
		 * 复用后端核验的目录，只返回路径
		 * @param backend 已启用的后端
		 * @param path 实际目录
		 * @param signal 本次查询的有效期
		 */
		async function find(backend: IExecutionBackend, path: string, signal: AbortSignal): Promise<TFindFilesResult> {
			return backend.files.findFiles?.({ ...input, workspaceRoot: backendRoot, path }, signal) ?? unavailable();
		}

		return this.#read(input.directory ?? ".", "directory", context, find);
	}

	/**
	 * 记录已交给模型的文件引用或工具读取，单纯预览不登记
	 * @param version 已核验的文件版本
	 */
	public rememberReadVersion(version: IReadFileVersion): void {
		this.#readVersions.set(version.path, version.digest);
	}

	/**
	 * 读取有界文本页或二进制文件的类型
	 * @param input 文件名和起始行、页长
	 * @param context 工具调用上下文
	 * @param pageLimit 本步骤可向模型返回的文本码点上限
	 */
	public readFile(
		input: IReadFileInput, context?: IExecutionCallContext, pageLimit?: number,
	): Promise<TReadFileResult> {
		const { path: requested, startLine = 1, maxLines = 100 }: IReadFileInput = input;
		/**
		 * 读取已确认目标的文件内容
		 * @param backend 已启用的后端
		 * @param path 实际文件路径
		 * @param signal 读取取消信号
		 */
		const read: TReadOperation<TReadFileResult> = async (
			backend: IExecutionBackend, path: string, signal: AbortSignal,
		): Promise<TReadFileResult> => {
			const result: TReadFileResult = await backend.files.readFile(
				{ ...input, workspaceRoot: this.#root, path, startLine, maxLines }, signal, pageLimit,
			);
			signal.throwIfAborted();
			// 后台进度刷新、验证或审阅不能替模型更新已知版本
			if (result.status === "ok" && result.version !== undefined &&
				(context === undefined || context.toolCallId !== undefined)) {
				this.rememberReadVersion({ path: result.path, digest: result.version });
			}

			return result;
		};

		return this.#read(requested, "file", context, read);
	}

	/**
	 * 在目录中按字面量搜索
	 * @param input 字面量、目录及分页参数
	 * @param context 工具调用上下文
	 */
	public searchFiles(input: ISearchFilesInput, context?: IExecutionCallContext): Promise<TSearchFilesResult> {
		const { directory, query, cursor, limit = 20 }: ISearchFilesInput = input;
		/**
		 * 在实际目录内查找原始查询文本
		 * @param backend 已启用的后端
		 * @param path 实际目录路径
		 * @param signal 读取取消信号
		 */
		const search: TReadOperation<TSearchFilesResult> = (
			backend: IExecutionBackend, path: string, signal: AbortSignal,
		): Promise<TSearchFilesResult> =>
			backend.files.searchFiles({ ...input, workspaceRoot: this.#root, path, query, cursor, limit }, signal);
		return this.#read(directory ?? ".", "directory", context, search);
	}

	/**
	 * 预检补丁目标且得到宿主授权后，执行绑定到原快照的改动
	 * @param input 补丁和可选的请求理由
	 * @param context 工具调用上下文
	 */
	public applyPatch(input: IApplyPatchInput, context?: IExecutionCallContext): Promise<TApplyPatchResult> {
		if (this.#allowsMutation?.() === false) {
			return Promise.resolve(this.#mutationDenied());
		}

		const hostSignal: AbortSignal = this.#host.signal;
		const currentScope: TWriteScope = this.#scope;
		const { patch, hostReason }: IApplyPatchInput = input;
		/**
		 * 预检本身只读，任何宿主写入都在展示绑定目标之后发生
		 * @param state 负责预检和执行补丁的后端
		 * @param signal 当前操作的取消信号
		 */
		const apply: TBackendOperation<TApplyPatchResult> = async (
			state: IExecutionState, signal: AbortSignal,
		): Promise<TApplyPatchResult> => {
			const prepared: Awaited<ReturnType<IExecutionBackend["files"]["preparePatch"]>> =
				await state.backend.files.preparePatch(this.#root, patch, signal, this.#readVersions);
			signal.throwIfAborted();
			if (prepared.status !== "prepared") {
				return prepared;
			}

			let scope: TWriteScope = hostReason === undefined ? currentScope : "host";
			const paths: readonly string[] = Object.freeze([...prepared.paths]);
			for (const path of paths) {
				if (!isFullyQualified(path)) {
					return { status: "unavailable", message: "后端无法确认补丁目标的绝对路径。" };
				}

				if (!isWithin(this.#root, path)) {
					scope = "host";
				}
			}

			const writeSignal: AbortSignal = scope === "host" ? AbortSignal.any([signal, hostSignal]) : signal;
			if (scope === "host") {
				const failure: IExecutionFailure | undefined = await this.#authorizeHost(
					Object.freeze({ kind: "patch", patch, paths }), hostReason ?? "修改工作区外的文件。",
					context, writeSignal,
				);
				if (failure !== undefined) {
					return failure;
				}
			}

			writeSignal.throwIfAborted();
			// 由后端重新确认快照并保留已发生的变更，避免取消后丢失部分写入结果
			const recorded: IRecordedExecution | undefined = this.#recordExecution?.({
				tool: "applyPatch", scope, paths,
			}, context);
			const result: TApplyPatchResult = await prepared.apply(scope, writeSignal);
			if (result.status === "applied" || result.status === "conflict") {
				applyPatchVersions(this.#readVersions, result);
			}

			// 后端未交回结果时保留未结算意图，续接时再核对磁盘
			recorded?.finish(result);
			return result;
		};

		return this.#withBackend(context, apply);
	}

	/** 恢复工作区权限、取消旧宿主授权并等待相关作业退出 */
	public revokeHost(): Promise<void> {
		const previous: AbortController = this.#host;
		this.#scope = "workspace";
		this.#host = new AbortController();
		previous.abort();
		return this.#state?.jobs.stopScope("host") ?? Promise.resolve();
	}

	/** 取消未完成的请求并关闭本次会话拥有的进程树 */
	public async close(): Promise<void> {
		this.#lifetime.abort();
		// 即使某个进程未能回收，也要等待其余操作记录已发生的变更
		const settled: PromiseSettledResult<unknown>[] =
			await Promise.allSettled([this.#state?.jobs.close(), ...this.#operations]);
		for (const result of settled) {
			if (result.status === "rejected") {
				throw result.reason;
			}
		}
	}
}
