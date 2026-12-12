import { randomUUID } from "node:crypto";

import { ExecutionOutput } from "./output.js";
import { isTerminalDimension, type ITerminalSubscription, TerminalOutput } from "./terminalOutput.js";
import type {
	ICommandBackend, IExecutionCallContext, IExecutionFailure, IExecutionReport, IExecutionSummary, IExecutionTerminal,
	IJobRunOptions, ILaunchRequest, IRecordedExecution, IRunningProcess, IWriteStdinInput, TBackendExit, TBackendStart,
	TExecutionRecorder, TExecutionResult, TJobStatus, TOutputChannel, TTerminalEvent, TWriteScope,
} from "./types.js";

/** 工具单次等待的最大毫秒数 */
export const MAX_WAIT_MS: number = 10_000;
/** 显式等待结算时允许较长的软等待，实际等待仍受轮次取消和活动时间限制 */
export const MAX_EXIT_WAIT_MS: number = 15 * 60_000;
/** 按结算顺序保留的历史作业数量 */
const MAX_SETTLED_JOBS: number = 32;
/** Node 单个计时器支持的最大延迟 */
const MAX_TIMER_MS: number = 0x7fffffff;

type TStopCause = "stopped" | "timed_out" | "spawn_failed";
type THandoffState = "foreground" | "handed_off" | "discarded";

interface ICaptureTarget {
	/** 后端确认启动后接管等待者通知的作业 */
	job: ExecutionJob | undefined;
}

interface IWaitRegistration {
	/** 等待过程持有的软超时计时器 */
	timer: NodeJS.Timeout | undefined;
}

interface IPendingStart {
	/** 准备启动时获准使用的权限 */
	readonly scope: TWriteScope;
	/** 可以中断后端初始化并拒绝接受迟到的启动结果 */
	readonly controller: AbortController;
	/** 已知启动结果前先保留，避免回收过程漏过迟到的进程 */
	readonly result: Promise<ExecutionJob | IExecutionFailure>;
}

/**
 * 取后端报告的错误说明
 * @param error 未知异常
 */
function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * 校验传入的软等待预算
 * @param value 待校验的毫秒数
 */
function isValidWait(value: number): boolean {
	return Number.isSafeInteger(value) && value >= 0 && value <= MAX_WAIT_MS;
}

/**
 * 读取可随异步启动改变的当前取消状态
 * @param signal 本次启动的信号
 */
function isAborted(signal: AbortSignal): boolean {
	return signal.aborted;
}

/**
 * 为未能交回的启动结果构造错误
 * @param request 已准备启动的请求
 */
function cancelledStart(request: ILaunchRequest): IExecutionFailure {
	return { status: "cancelled", message: "执行在交回前已取消", scope: request.scope, cwd: request.cwd };
}

/**
 * 等待启动结果或当前调用取消，迟到的启动结果仍由会话负责回收
 * @param launch 已纳入回收范围的启动任务
 */
function waitForStartup(launch: IPendingStart): Promise<ExecutionJob | IExecutionFailure | undefined> {
	const signal: AbortSignal = launch.controller.signal;
	if (signal.aborted) {
		return Promise.resolve(undefined);
	}

	/**
	 * 将启动完成和取消竞争为同一个调用结果
	 * @param resolve 完成当前调用的等待
	 * @param reject 传递未预期的启动异常
	 */
	function wait(resolve: (value?: ExecutionJob | IExecutionFailure) => void, reject: (reason: unknown) => void): void {
		/** 让调用先响应取消，保留后台启动任务 */
		function cancel(): void {
			resolve();
		}

		/**
		 * 接收启动结果并解除取消监听
		 * @param result 后端实际启动结果
		 */
		function started(result: ExecutionJob | IExecutionFailure): void {
			signal.removeEventListener("abort", cancel);
			resolve(result);
		}

		/**
		 * 解除取消监听并交还异常
		 * @param error 启动流程未处理的异常
		 */
		function failed(error: unknown): void {
			signal.removeEventListener("abort", cancel);
			reject(error);
		}

		signal.addEventListener("abort", cancel, { once: true });
		void launch.result.then(started, failed);
	}

	return new Promise<ExecutionJob | IExecutionFailure | undefined>(wait);
}

/** 忽略由作业状态负责报告的后台回收拒绝 */
function ignoreStopFailure(): void {}

/** 忽略值以释放串行输入队列 */
function releaseInputQueue(): void {}

class ExecutionJob {
	public readonly id: string = randomUUID();
	public readonly scope: TWriteScope;
	private readonly request: ILaunchRequest;
	private readonly shell: string | undefined;
	private readonly startedAt: number = Date.now();
	private readonly startTime: number = performance.now();
	private readonly process: IRunningProcess;
	private readonly output: ExecutionOutput;
	private readonly terminal: TerminalOutput | undefined;
	private readonly exited: Promise<TBackendExit | undefined>;
	private readonly afterSettle: (job: ExecutionJob) => void;
	private readonly recordExecution: TExecutionRecorder | undefined;
	private readonly launched: IRecordedExecution | undefined;
	private readonly waiters: Set<() => void> = new Set();
	private readonly exitWaiters: Set<() => void> = new Set();
	private readonly inputLifetime: AbortController = new AbortController();
	private handoff: THandoffState = "foreground";
	private status: TJobStatus = "running";
	private endTime: number | undefined;
	private outcome: TBackendExit | undefined;
	private exitError: string | undefined;
	private message: string | undefined;
	private timer: NodeJS.Timeout | undefined;
	private stdinClosed: boolean = false;
	private inputQueue: Promise<void> = Promise.resolve();
	private stopTask: Promise<void> | undefined;
	private stopCause: TStopCause | undefined;

	/**
	 * 接管后端已启动的进程，并以这个时刻为硬超时起点
	 * @param request 实际启动请求
	 * @param started 包含进程句柄与 shell 方言的启动结果
	 * @param output 在启动期间也能采集的日志
	 * @param terminal 仅宿主 PTY 持有的原始终端输出
	 * @param timeoutMs 从成功启动起计算的硬超时
	 * @param afterSettle 结算后更新会话留存的回调
	 * @param recordExecution 用于后续显式作业操作的记录器
	 * @param launched 绑定发起轮次的启动记录
	 */
	public constructor(
		request: ILaunchRequest, started: Extract<TBackendStart, { status: "started" }>,
		output: ExecutionOutput, terminal: TerminalOutput | undefined, timeoutMs: number | undefined,
		afterSettle: (job: ExecutionJob) => void, recordExecution?: TExecutionRecorder, launched?: IRecordedExecution,
	) {
		this.request = request;
		this.scope = request.scope;
		this.shell = started.shell;
		this.process = started.process;
		this.output = output;
		this.terminal = terminal;
		this.afterSettle = afterSettle;
		this.recordExecution = recordExecution;
		this.launched = launched;
		this.exited = this.observeExit();
		if (timeoutMs !== undefined) {
			this.scheduleTimeout(this.startTime + timeoutMs);
		}
	}

	/** 进程树尚未确认退出 */
	public get active(): boolean {
		return this.endTime === undefined;
	}

	/** 工具调用已成功交回此作业 */
	public get visible(): boolean {
		return this.handoff === "handed_off";
	}

	/** 在交回前已取消，确认回收后可立即释放日志 */
	public get discarded(): boolean {
		return this.handoff === "discarded";
	}

	/** 让当前会话接管作业，包含在软等待内已正常结束的命令 */
	public publish(): void {
		this.handoff = "handed_off";
		if (!this.active) {
			this.afterSettle(this);
		}
	}

	/** 放弃交回，并在确认退出后丢弃此作业的可读记录 */
	public abandon(): void {
		this.handoff = "discarded";
		if (!this.active) {
			this.afterSettle(this);
		}
	}

	/** 读取用于状态列表或权限判断的快照 */
	public summary(): IExecutionSummary {
		return {
			sessionId: this.id, description: this.request.description, scope: this.scope, cwd: this.request.cwd,
			shell: this.shell, inputMode: this.request.inputMode, startedAt: this.startedAt, status: this.status,
			startCursor: this.output.startCursor, endCursor: this.output.endCursor,
		};
	}

	/**
	 * 返回作业快照及指定位置开始的日志页
	 * @param cursor 要读取的字节位置
	 */
	public report(cursor: number = 0): IExecutionReport {
		return {
			...this.summary(), durationMs: Math.floor((this.endTime ?? performance.now()) - this.startTime),
			exitCode: this.status === "exited" && this.outcome?.status === "exited" ? this.outcome.exitCode : undefined,
			message: this.message, output: this.output.read(cursor),
		};
	}

	/** 保留 PTY 生命周期和退出结果，终端回显只留在内存的滚动记录 */
	public recordedReport(): IExecutionReport {
		const report: IExecutionReport = this.report();
		if (report.inputMode !== "pty") {
			return report;
		}

		return { ...report, output: { ...report.output, chunks: [] } };
	}

	/** 通知等待新增日志或状态的调用者 */
	public notify(): void {
		for (const waiter of this.waiters) {
			waiter();
		}

		// stopping 期间仍可能有尾部输出或回收失败，必须等到真实终态
		if (!this.active) {
			for (const waiter of this.exitWaiters) {
				waiter();
			}
		}
	}

	/**
	 * 等到进程有新事件、软等待届满或调用被取消
	 * @param waitMs 最长等待时间，单位为毫秒
	 * @param signal 当前工具调用的取消信号
	 * @param untilExit 仅在确认结算时唤醒，避免频繁日志打断等待
	 */
	public async waitForChange(waitMs: number, signal?: AbortSignal, untilExit: boolean = false): Promise<void> {
		if (!this.active || waitMs <= 0 || signal?.aborted === true) {
			return;
		}

		const waiters: Set<() => void> = untilExit ? this.exitWaiters : this.waiters;
		/**
		 * 注册同时受事件、超时和取消驱动的一次性等待
		 * @param resolve 完成当前等待
		 */
		function wait(resolve: () => void): void {
			const registration: IWaitRegistration = { timer: undefined };
			/** 解除本次等待的所有来源并交回调用 */
			function finish(): void {
				clearTimeout(registration.timer);
				waiters.delete(finish);
				signal?.removeEventListener("abort", finish);
				resolve();
			}

			registration.timer = setTimeout(finish, waitMs);
			waiters.add(finish);
			signal?.addEventListener("abort", finish, { once: true });
		}

		await new Promise<void>(wait);
	}

	/**
	 * 将写入和 EOF 操作串行提交，每一步实际开始前检查权限生命周期
	 * @param input 已通过工具输入校验的操作
	 * @param signal 当前调用的取消信号
	 * @param context 发起本次写入的工具上下文
	 */
	public writeInput(
		input: IWriteStdinInput, signal?: AbortSignal, context?: IExecutionCallContext,
	): Promise<IExecutionFailure | undefined> {
		/** 等上一次输入结算后再次校验当前作业 */
		const send: () => Promise<IExecutionFailure | undefined> = (): Promise<IExecutionFailure | undefined> =>
			this.sendInput(input, signal, context);
		return this.enqueueInput(send);
	}

	/**
	 * 只将正在运行的宿主 PTY 绑定到实际界面输入
	 * @param receive 界面终端的数据回调
	 * @param hostLifetime 当前会话宿主授权的生命周期
	 */
	public attachTerminal(
		receive: (event: TTerminalEvent) => void, hostLifetime: AbortSignal,
	): IExecutionTerminal | undefined {
		if (!this.visible || this.status !== "running" || this.inputLifetime.signal.aborted || hostLifetime.aborted ||
			this.terminal === undefined || this.process.writeTerminal === undefined ||
			this.process.resizeTerminal === undefined) {
			return undefined;
		}

		const writeBytes: NonNullable<IRunningProcess["writeTerminal"]> = this.process.writeTerminal.bind(this.process);
		const resizeTerminal: NonNullable<IRunningProcess["resizeTerminal"]> =
			this.process.resizeTerminal.bind(this.process);
		const connection: ITerminalSubscription | undefined = this.terminal.attach(receive);
		if (connection === undefined) {
			return undefined;
		}

		const signal: AbortSignal = AbortSignal.any([connection.signal, this.inputLifetime.signal, hostLifetime]);
		const enqueue: <TResult>(send: () => Promise<TResult>) => Promise<TResult> = this.enqueueInput.bind(this);
		/**
		 * 将用户输入或终端自动回应交给锁定的作业
		 * @param data 需要保持原样的字符或字节
		 * @param lifetime 本次输入由界面决定的有效期
		 */
		function write(data: string | Uint8Array, lifetime?: AbortSignal): Promise<void> {
			const copy: string | Uint8Array = typeof data === "string" ? data : Uint8Array.from(data);
			const authorization: AbortSignal = lifetime === undefined ? signal : AbortSignal.any([signal, lifetime]);
			/** 排队后再次检查旧视图是否已经解绑或失去授权 */
			function send(): Promise<void> {
				authorization.throwIfAborted();
				return writeBytes(copy, authorization);
			}

			return enqueue(send);
		}

		/**
		 * 将当前终端面板的字符网格大小送给同一个作业
		 * @param columns 字符列数
		 * @param rows 字符行数
		 */
		function resize(columns: number, rows: number): Promise<void> {
			if (!isTerminalDimension(columns) || !isTerminalDimension(rows)) {
				return Promise.reject(new Error("终端的行列数必须是有效的正整数"));
			}

			/** 在调用实际 PTY 前确认当前界面连接仍然有效 */
			function send(): Promise<void> {
				signal.throwIfAborted();
				return resizeTerminal(columns, rows, signal);
			}

			return enqueue(send);
		}

		return { write, resize, detach: connection.detach.bind(connection) };
	}

	/**
	 * 按顺序执行可信终端输入或模型已经获准的输入操作
	 * @param send 真正开始操作时才调用的发送器
	 */
	private enqueueInput<TResult>(send: () => Promise<TResult>): Promise<TResult> {
		const operation: Promise<TResult> = this.inputQueue.then(send);
		this.inputQueue = operation.then(releaseInputQueue, releaseInputQueue);
		return operation;
	}

	/**
	 * 只记录实际会发起回收的显式停止请求
	 * @param context 发起本次停止的工具上下文
	 */
	public stop(context?: IExecutionCallContext): IExecutionReport {
		if (this.active && this.stopTask === undefined) {
			const recorded: IRecordedExecution | undefined = this.recordExecution?.({
				tool: "stopExecution", jobId: this.id, cwd: this.request.cwd, scope: this.scope,
			}, context);
			void this.requestStop("stopped", recorded).catch(ignoreStopFailure);
		}

		return this.report();
	}

	/**
	 * 标记正在回收并复用现有的终止任务
	 * @param cause 首次触发终止的原因
	 * @param recorded 发起回收的显式工具操作记录
	 */
	public requestStop(cause: TStopCause, recorded?: IRecordedExecution): Promise<void> {
		if (!this.active) {
			return Promise.resolve();
		}

		if (this.stopTask !== undefined) {
			return this.stopTask;
		}

		this.stopCause ??= cause;
		/** 在开始回收前先公开可复用的任务，避免同步重入 */
		const stop: () => Promise<void> = (): Promise<void> => this.terminate(recorded);
		this.stopTask = Promise.resolve().then(stop);
		this.status = "stopping";
		this.message = undefined;
		this.inputLifetime.abort();
		this.terminal?.close();
		this.notify();
		return this.stopTask;
	}

	/**
	 * 构造携带工作目录、shell 和实际权限的操作错误
	 * @param status 本次操作失败的类别
	 * @param message 错误说明
	 */
	public failure(status: IExecutionFailure["status"], message: string): IExecutionFailure {
		return { status, message, scope: this.scope, cwd: this.request.cwd, shell: this.shell };
	}

	/**
	 * 调用后端写入或关闭 stdin，拒绝失去权限或作业已结算后的操作
	 * @param input 要执行的 stdin 操作
	 * @param signal 当前工具调用的取消信号
	 * @param context 发起本次写入的工具上下文
	 */
	private async sendInput(
		input: IWriteStdinInput, signal?: AbortSignal, context?: IExecutionCallContext,
	): Promise<IExecutionFailure | undefined> {
		if (signal?.aborted === true) {
			return this.failure("cancelled", "输入操作已取消");
		}

		if (this.status !== "running" || this.inputLifetime.signal.aborted) {
			return this.failure("invalid_input", "该作业当前只允许读取输出");
		}

		if (this.request.inputMode === "none" || this.stdinClosed) {
			return this.failure("invalid_input", "该作业的标准输入已关闭");
		}

		if (input.closeStdin === true && this.request.inputMode !== "pipe") {
			return this.failure("invalid_input", "只有 pipe 模式允许关闭标准输入");
		}

		const operation: AbortSignal = signal === undefined
			? this.inputLifetime.signal
			: AbortSignal.any([signal, this.inputLifetime.signal]);
		const recorded: IRecordedExecution | undefined = this.recordExecution?.({
			tool: "writeStdin", jobId: this.id, cwd: this.request.cwd, scope: this.scope,
			inputBytes: Buffer.byteLength(input.chars ?? ""), closeStdin: input.closeStdin === true,
		}, context);
		let wrote: boolean = false;
		let closed: boolean = false;
		let failure: IExecutionFailure | undefined;
		try {
			if (input.chars !== undefined && input.chars.length > 0) {
				await this.process.writeStdin(input.chars, operation);
				wrote = true;
			}

			if (input.closeStdin === true) {
				operation.throwIfAborted();
				await this.process.closeStdin(operation);
				this.stdinClosed = true;
				closed = true;
			}
		} catch (error) {
			failure = operation.aborted
				? this.failure("cancelled", "输入操作已取消")
				: this.failure("spawn_failed", `无法使用标准输入：${errorMessage(error)}`);
		}

		// 即使调用取消也要交回已被后端确认的部分写入或关闭结果
		recorded?.finish({
			status: failure?.status ?? "ok", wrote, closed,
			...(failure === undefined ? {} : { message: failure.message }),
		});
		return failure;
	}

	/** 等待后端确认进程退出并完成输出，保持手动回收的独立确认 */
	private async observeExit(): Promise<TBackendExit | undefined> {
		let result: TBackendExit;
		try {
			result = await this.process.exited;
		} catch (error) {
			// 丢失退出通知时仍要向后端确认回收，不能直接把作业记为已经结束
			this.exitError = errorMessage(error);
			void this.requestStop("spawn_failed").catch(ignoreStopFailure);
			return undefined;
		}

		this.outcome = result;
		if (this.status !== "stopping") {
			this.complete(result.status, result.status === "exited" ? undefined : result.message);
		}

		return result;
	}

	/**
	 * 调用后端回收并等待末尾输出，失败后允许再次停止
	 * @param recorded 发起回收的显式工具操作记录
	 */
	private async terminate(recorded?: IRecordedExecution): Promise<void> {
		try {
			await this.process.stop();
			await this.exited;
			this.complete(this.stopCause ?? "stopped", this.exitError);
		} catch (error) {
			this.stopTask = undefined;
			if (this.outcome !== undefined) {
				this.complete(this.outcome.status, this.outcome.status === "exited" ? undefined : this.outcome.message);
				recorded?.finish(this.recordedReport());
				return;
			}

			this.status = "running";
			this.message = `未能确认进程树已停止：${errorMessage(error)}`;
			this.notify();
			recorded?.finish(this.failure("spawn_failed", this.message));
			throw error;
		}

		recorded?.finish(this.recordedReport());
	}

	/**
	 * 硬超时以单调时钟计量，超过计时器单次上限时分段等待
	 * @param deadline 进程开始后计算的单调时钟截止位置
	 */
	private scheduleTimeout(deadline: number): void {
		/** 检查是否到达硬截止点并请求回收 */
		const check: () => void = (): void => {
			if (performance.now() < deadline) {
				this.scheduleTimeout(deadline);
				return;
			}

			void this.requestStop("timed_out").catch(ignoreStopFailure);
		};

		this.timer = setTimeout(check, Math.min(MAX_TIMER_MS, Math.max(0, Math.ceil(deadline - performance.now()))));
	}

	/**
	 * 固定最终状态与执行时长，再释放等待者及输入操作
	 * @param status 确认回收后的状态
	 * @param message 后端报告的细节
	 */
	private complete(status: TJobStatus, message?: string): void {
		clearTimeout(this.timer);
		this.output.finish();
		this.status = status;
		this.endTime = performance.now();
		this.message = message;
		// 不把 PTY 回显复制进持久化消息，退出失败的普通日志即使跨页也要带回诊断线索
		if (this.request.inputMode !== "pty" && (status === "timed_out" || status === "spawn_failed" ||
			(this.outcome?.status === "exited" && status === "exited" && this.outcome.exitCode !== 0))) {
			const excerpt: string | undefined = this.output.failureExcerpt();
			if (excerpt !== undefined) {
				this.message = message === undefined ? excerpt : `${message}\n${excerpt}`;
			}
		}

		this.inputLifetime.abort();
		this.terminal?.close();
		this.notify();
		this.afterSettle(this);
		// 仅在进程树实际结算时履行启动记录，避免交回或丢弃作业时重复报告
		this.launched?.settle(this.recordedReport());
	}
}

/** 把受控后端进程关联到单次会话中的作业和输出页 */
export class ExecutionJobs {
	private readonly backend: ICommandBackend;
	private readonly recordExecution: TExecutionRecorder | undefined;
	private readonly jobs: Map<string, ExecutionJob> = new Map();
	private readonly pending: Set<IPendingStart> = new Set();
	private readonly settled: string[] = [];
	private closed: boolean = false;

	/**
	 * 建立只调用注入后端的作业管理器
	 * @param backend 负责启动和回收进程树的后端
	 * @param recordExecution 已获得授权的副作用记录器
	 */
	public constructor(backend: ICommandBackend, recordExecution?: TExecutionRecorder) {
		this.backend = backend;
		this.recordExecution = recordExecution;
	}

	/**
	 * 启动作业，软等待结束后交给会话持有
	 * @param request 已通过授权与路径解析的请求
	 * @param options 当前轮次的等待及取消选项
	 */
	public async run(request: ILaunchRequest, options: IJobRunOptions = {}): Promise<TExecutionResult> {
		const yieldTimeMs: number = options.yieldTimeMs ?? MAX_WAIT_MS;
		const timeoutMs: number | undefined = options.timeoutMs;
		if (!isValidWait(yieldTimeMs) || (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1))) {
			return { status: "invalid_input", message: "等待时间或硬超时超出允许范围" };
		}

		if (this.closed) {
			return { status: "unavailable", message: "执行会话已关闭" };
		}

		const controller: AbortController = new AbortController();
		const foreground: ICaptureTarget = { job: undefined };
		/** 取消尚未交回的启动和前台等待 */
		function cancelRun(): void {
			controller.abort();
			foreground.job?.abandon();
			void foreground.job?.requestStop("stopped").catch(ignoreStopFailure);
		}

		if (options.signal?.aborted === true) {
			return cancelledStart(request);
		}

		options.signal?.addEventListener("abort", cancelRun, { once: true });
		/** 后端启动前先把请求注册为可回收的待启动任务 */
		const begin: () => Promise<ExecutionJob | IExecutionFailure> = ():
			Promise<ExecutionJob | IExecutionFailure> => this.start(request, controller.signal, timeoutMs, options.context);
		const launch: IPendingStart = {
			scope: request.scope, controller, result: Promise.resolve().then(begin),
		};
		this.pending.add(launch);
		let cleanupDetached: boolean = false;
		try {
			const started: ExecutionJob | IExecutionFailure | undefined = await waitForStartup(launch);
			if (started === undefined) {
				cleanupDetached = true;
				void this.reapCancelledLaunch(launch).catch(ignoreStopFailure);
				return cancelledStart(request);
			}

			if (!(started instanceof ExecutionJob)) {
				return started;
			}

			foreground.job = started;

			await started.waitForChange(yieldTimeMs, controller.signal, true);

			if (controller.signal.aborted) {
				started.abandon();
				void started.requestStop("stopped").catch(ignoreStopFailure);
				return cancelledStart(request);
			}

			started.publish();
			return started.report();
		} finally {
			if (!cleanupDetached) {
				this.pending.delete(launch);
			}

			options.signal?.removeEventListener("abort", cancelRun);
		}
	}

	/** 返回所有可访问的活跃或近期已结算作业 */
	public list(): IExecutionSummary[] {
		const summaries: IExecutionSummary[] = [];
		for (const job of this.jobs.values()) {
			if (job.visible) {
				summaries.push(job.summary());
			}
		}

		return summaries;
	}

	/**
	 * 查找仍可写入的作业，供上层检查授权
	 * @param sessionId 当前会话内的作业编号
	 */
	public getActiveJob(sessionId: string): IExecutionSummary | undefined {
		const job: ExecutionJob | undefined = this.jobs.get(sessionId);
		return job?.visible === true && job.active ? job.summary() : undefined;
	}

	/**
	 * 为可信终端组件连接指定作业的原始数据
	 * @param sessionId 当前会话内的作业编号
	 * @param receive 终端组件注册的数据接收器
	 * @param hostLifetime 当前会话宿主授权的生命周期
	 */
	public attachTerminal(
		sessionId: string, receive: (event: TTerminalEvent) => void, hostLifetime: AbortSignal,
	): IExecutionTerminal | undefined {
		return this.closed ? undefined : this.jobs.get(sessionId)?.attachTerminal(receive, hostLifetime);
	}

	/**
	 * 执行输入操作，必要时等待增量输出或状态变化
	 * @param input 作业编号、输入内容和分页位置
	 * @param signal 当前轮次的取消信号
	 * @param context 发起本次写入的工具上下文
	 */
	public async writeStdin(
		input: IWriteStdinInput, signal?: AbortSignal, context?: IExecutionCallContext,
	): Promise<TExecutionResult> {
		const job: ExecutionJob | undefined = this.jobs.get(input.sessionId);
		if (job?.visible !== true) {
			return { status: "not_found", message: "找不到该执行作业" };
		}

		const cursor: number = input.cursor ?? 0;
		const untilExit: boolean = input.waitForExit === true;
		const waitMs: number = input.waitMs ?? (untilExit ? 60_000 : 0);
		const maxWait: number = untilExit ? MAX_EXIT_WAIT_MS : MAX_WAIT_MS;
		if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > maxWait ||
			!Number.isSafeInteger(cursor) || cursor < 0) {
			return job.failure("invalid_input", "等待时间或输出游标无效");
		}

		if (input.closeStdin === true || (input.chars !== undefined && input.chars.length > 0)) {
			const error: IExecutionFailure | undefined = await job.writeInput(input, signal, context);
			if (error !== undefined) {
				return error;
			}
		}

		if (untilExit || cursor >= job.summary().endCursor) {
			await job.waitForChange(waitMs, signal, untilExit);
		}

		return signal?.aborted === true ? job.failure("cancelled", "读取操作已取消") : job.report(cursor);
	}

	/**
	 * 发起一次回收并立即交回当前状态和日志
	 * @param sessionId 要回收的作业编号
	 * @param context 发起本次停止的工具上下文
	 */
	public stop(sessionId: string, context?: IExecutionCallContext): TExecutionResult {
		const job: ExecutionJob | undefined = this.jobs.get(sessionId);
		if (job?.visible !== true) {
			return { status: "not_found", message: "找不到该执行作业" };
		}

		try {
			return job.stop(context);
		} catch (error) {
			return job.failure("spawn_failed", errorMessage(error));
		}
	}

	/**
	 * 同步标记指定权限下的启动与作业已撤销，再等待回收
	 * @param scope 需要收回的实际权限范围
	 */
	public stopScope(scope: TWriteScope): Promise<void> {
		return this.stopMatching(scope);
	}

	/** 关闭会话，停止所有启动和作业并确认回收 */
	public close(): Promise<void> {
		this.closed = true;
		return this.stopMatching();
	}

	/**
	 * 调后端启动并处理取消后才成功的晚到进程
	 * @param request 实际启动请求
	 * @param signal 启动及前台阶段的取消状态
	 * @param timeoutMs 成功启动后的硬超时
	 * @param context 发起启动的工具上下文
	 */
	private async start(
		request: ILaunchRequest, signal: AbortSignal, timeoutMs?: number, context?: IExecutionCallContext,
	): Promise<ExecutionJob | IExecutionFailure> {
		if (isAborted(signal)) {
			return cancelledStart(request);
		}

		const output: ExecutionOutput = new ExecutionOutput();
		const terminal: TerminalOutput | undefined = request.scope === "host" && request.inputMode === "pty"
			? new TerminalOutput()
			: undefined;
		const target: ICaptureTarget = { job: undefined };
		/**
		 * 在进程生命周期内接收数据并唤醒等待输出的调用
		 * @param channel 数据来源
		 * @param bytes 本次到达的字节
		 */
		function capture(channel: TOutputChannel, bytes: Uint8Array): void {
			if (target.job?.active === false) {
				return;
			}

			const before: number = output.endCursor;
			output.append(channel, bytes);
			if (channel === "terminal") {
				terminal?.append(bytes);
			}

			if (output.endCursor !== before) {
				target.job?.notify();
			}
		}

		const recorded: IRecordedExecution | undefined = this.recordExecution?.({
			tool: request.action.kind === "command" ? "execCommand" : "runCode", request,
		}, context);
		let result: TBackendStart;
		try {
			result = await this.backend.start(request, capture, signal);
		} catch (error) {
			// 没有后端确认时保留未结算的启动意图，由恢复流程核对可能已发生的操作
			return signal.aborted ? cancelledStart(request) : {
				status: "spawn_failed", message: errorMessage(error), scope: request.scope, cwd: request.cwd,
			};
		}

		if (result.status !== "started") {
			const failure: IExecutionFailure = { scope: request.scope, cwd: request.cwd, ...result };
			recorded?.finish(failure);
			return signal.aborted ? cancelledStart(request) : failure;
		}

		/**
		 * 结算后更新会话保留窗口
		 * @param settled 已确认退出的作业
		 */
		const onSettle: (settled: ExecutionJob) => void = (settled: ExecutionJob): void => {
			this.retainSettled(settled);
		};

		const job: ExecutionJob = new ExecutionJob(
			request, result, output, terminal, timeoutMs, onSettle, this.recordExecution, recorded,
		);
		target.job = job;
		this.jobs.set(job.id, job);
		recorded?.finish(job.recordedReport());
		return job;
	}

	/**
	 * 轮次已经收到取消结果时继续回收迟到的进程
	 * @param launch 仍可能交回进程句柄的后台启动任务
	 */
	private async reapCancelledLaunch(launch: IPendingStart): Promise<void> {
		try {
			const result: ExecutionJob | IExecutionFailure = await launch.result;
			if (result instanceof ExecutionJob) {
				result.abandon();
				await result.requestStop("stopped");
			}
		} finally {
			this.pending.delete(launch);
		}
	}

	/**
	 * 取消全部匹配的启动并等待已有及晚到的作业回收
	 * @param scope 限定权限，省略时包括全部作业
	 */
	private async stopMatching(scope?: TWriteScope): Promise<void> {
		const stops: Promise<void>[] = [];
		const known: Map<ExecutionJob, Promise<void>> = new Map();
		/**
		 * 复用本次操作内已经发出的回收请求，包含刚返回进程的待启动任务
		 * @param job 需要回收的作业
		 */
		function stopKnown(job: ExecutionJob): Promise<void> {
			const existing: Promise<void> | undefined = known.get(job);
			if (existing !== undefined) {
				return existing;
			}

			const task: Promise<void> = job.requestStop("stopped");
			known.set(job, task);
			return task;
		}

		/**
		 * 后端忽略取消并返回进程时继续等待实际回收
		 * @param result 挂起请求的最终启动结果
		 */
		async function stopLate(result: ExecutionJob | IExecutionFailure): Promise<void> {
			if (result instanceof ExecutionJob) {
				await stopKnown(result);
			}
		}

		for (const launch of this.pending) {
			if (scope === undefined || launch.scope === scope) {
				launch.controller.abort();
				stops.push(launch.result.then(stopLate));
			}
		}

		for (const job of this.jobs.values()) {
			if (job.active && (scope === undefined || job.scope === scope)) {
				stops.push(stopKnown(job));
			}
		}

		const settled: PromiseSettledResult<void>[] = await Promise.allSettled(stops);
		const errors: unknown[] = [];
		for (const result of settled) {
			if (result.status === "rejected") {
				errors.push(result.reason);
			}
		}

		if (errors.length > 0) {
			throw new AggregateError(errors, "未能回收全部执行作业");
		}
	}

	/**
	 * 保留最近已结算的可访问日志，释放超过上限的作业
	 * @param job 已完成的作业
	 */
	private retainSettled(job: ExecutionJob): void {
		if (job.discarded) {
			this.jobs.delete(job.id);
			return;
		}

		if (!job.visible) {
			return;
		}

		this.settled.push(job.id);
		if (this.settled.length > MAX_SETTLED_JOBS) {
			const oldest: string | undefined = this.settled.shift();
			if (oldest !== undefined) {
				this.jobs.delete(oldest);
			}
		}
	}
}
