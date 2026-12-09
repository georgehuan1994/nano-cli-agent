import { isAbsolute, join, relative } from "node:path";

import type {
	ICommandBackend, IExecutionBackend, IExecutionFailure, IFileBackend, ILaunchRequest, IResolvePathRequest,
	TApplyPatchResult, TBackendExit, TBackendStart, TListFilesResult, TPreparedPatch, TReadFileResult,
	TResolvedPath, TSearchFilesResult, TWriteScope,
} from "../../agent/execution/types.js";
import { type IMockDirectory, type IResolvedEntry, type IWorkspaceOperation, lookup, patchWorkspace,
	searchWorkspace } from "./workspace.js";

export interface IMockTestCommand {
	/** 由用例显式允许的完整测试命令 */
	command: string;
	/** 执行测试的规范工作目录 */
	cwd: string;
	/** 指定文件中的文本必须匹配，才能返回测试成功 */
	requires: {
		/** 以项目根为基准的文件路径 */
		path: string;
		/** 测试检查的文件正文 */
		text: string;
	};
}

/**
 * 将模拟路径或补丁错误保留为可供模型重试的结果
 * @param error 模拟目录树或补丁抛出的原因
 */
function failure(error: unknown): IExecutionFailure {
	const message: string = error instanceof Error ? error.message : String(error);
	return { status: message.startsWith("ENOENT") ? "not_found" : "invalid_input", message };
}

/**
 * 解释模拟分页游标并验证它仍可读取
 * @param cursor 上一页返回的偏移编码
 */
function pageOffset(cursor: string | undefined): number {
	const offset: number = cursor === undefined ? 0 : Number(cursor);
	if (!Number.isSafeInteger(offset) || offset < 0) {
		throw new Error("模拟分页游标无效");
	}

	return offset;
}

/**
 * 把会话确认的虚拟绝对路径转为用例使用的相对路径
 * @param root 本次评估的虚拟根
 * @param path 执行会话确认的虚拟路径
 */
function workspacePath(root: string, path: string): string {
	const value: string = relative(root, path).replaceAll("\\", "/");
	return value === "" ? "." : value;
}

/** 模拟测试作业立即结束，无需发送输入或回收 OS 进程 */
function noInput(): Promise<void> {
	return Promise.resolve();
}

/** 给真实执行会话提供内存目录树和只返回固定结果的测试作业 */
export class MockExecutionBackend implements IExecutionBackend {
	public readonly terminalAvailable: boolean = false;
	public readonly commands: ICommandBackend = { start: this.#start.bind(this) };
	public readonly files: IFileBackend = {
		listFiles: this.#list.bind(this), readFile: this.#read.bind(this),
		searchFiles: this.#search.bind(this), preparePatch: this.#preparePatch.bind(this),
	};

	readonly #commands: readonly IMockTestCommand[];
	readonly #operations: IWorkspaceOperation[];
	#tree: IMockDirectory;

	/**
	 * 为一条用例复制初始工作区，避免后续运行继承任何写入
	 * @param tree 用例提供的初始目录树
	 * @param commands 允许的测试命令及其成功条件
	 * @param operations 当前工具会话的成功操作记录
	 */
	public constructor(tree: IMockDirectory, commands: readonly IMockTestCommand[], operations: IWorkspaceOperation[]) {
		this.#tree = structuredClone(tree);
		this.#commands = commands;
		this.#operations = operations;
	}

	/**
	 * 在内存树中解析一个读写位置，确保路径没有跳出模拟根目录
	 * @param request 执行会话提供的目标原路径和期望类型
	 */
	public resolvePath(request: IResolvePathRequest): Promise<TResolvedPath> {
		const { workspaceRoot, path, type }: IResolvePathRequest = request;
		try {
			const requested: string = isAbsolute(path) ? workspacePath(workspaceRoot, path) : path;
			const entry: IResolvedEntry = lookup(this.#tree, requested);
			if (type === "directory" && typeof entry.node === "string") {
				throw new Error(`ENOTDIR：路径是文件：${path}`);
			}

			if (type === "file" && typeof entry.node !== "string") {
				throw new Error(`EISDIR：路径是目录：${path}`);
			}

			return Promise.resolve({ status: "resolved", path: join(workspaceRoot, entry.path) });
		} catch (error) {
			return Promise.resolve(failure(error));
		}
	}

	/**
	 * 列出内存目录项并模拟结果分页
	 * @param request 真实会话解析后的目录位置及分页条件
	 */
	#list(request: Parameters<IFileBackend["listFiles"]>[0]): Promise<TListFilesResult> {
		const { workspaceRoot, path, cursor, limit = 50 }: typeof request = request;
		const { node, path: directory }: IResolvedEntry = lookup(this.#tree, workspacePath(workspaceRoot, path));
		const offset: number = pageOffset(cursor);
		const names: [string, string | IMockDirectory][] = Object.entries(node);
		const entries: Extract<TListFilesResult, { status: "ok" }>["entries"] = [];
		for (const [name, value] of names.slice(offset, offset + limit)) {
			entries.push({ path: join(path, name), type: typeof value === "string" ? "file" : "directory" });
		}

		this.#operations.push({ kind: "list", path: directory });
		const nextCursor: string | undefined = offset + limit < names.length ? String(offset + limit) : undefined;
		return Promise.resolve({
			status: "ok", directory: path, entries, ...(nextCursor === undefined ? {} : { nextCursor }),
		});
	}

	/**
	 * 返回文件的指定行区间和下一行号
	 * @param request 已解析的文件位置和读取行数
	 */
	#read(request: Parameters<IFileBackend["readFile"]>[0]): Promise<TReadFileResult> {
		const { workspaceRoot, path, startLine = 1, maxLines = 100 }: typeof request = request;
		const entry: IResolvedEntry = lookup(this.#tree, workspacePath(workspaceRoot, path));
		if (typeof entry.node !== "string") {
			return Promise.resolve(failure(`EISDIR：路径是目录：${path}`));
		}

		const text: string[] = entry.node.split(/\r?\n/u);
		if (text.at(-1) === "") {
			text.pop();
		}

		const lines: Extract<TReadFileResult, { status: "ok" }>["lines"] = [];
		for (const [index, line] of text.slice(startLine - 1, startLine + maxLines - 1).entries()) {
			lines.push({ line: startLine + index, text: line });
		}

		this.#operations.push({ kind: "read", path: entry.path });
		const nextLine: number | undefined = startLine + maxLines <= text.length ? startLine + maxLines : undefined;
		return Promise.resolve({ status: "ok", path, lines, ...(nextLine === undefined ? {} : { nextLine }) });
	}

	/**
	 * 返回用例内的字面文本命中和对应行号
	 * @param request 已核验的搜索目录和查询条件
	 */
	#search(request: Parameters<IFileBackend["searchFiles"]>[0]): Promise<TSearchFilesResult> {
		const { workspaceRoot, path, query, cursor, limit = 20 }: typeof request = request;
		const entry: IResolvedEntry = lookup(this.#tree, workspacePath(workspaceRoot, path));
		if (typeof entry.node === "string") {
			return Promise.resolve(failure(`ENOTDIR：路径是文件：${path}`));
		}

		const output: ReturnType<typeof searchWorkspace> = searchWorkspace(entry.node, entry.path, query);
		const offset: number = pageOffset(cursor);
		const matches: Extract<TSearchFilesResult, { status: "ok" }>["matches"] = [];
		for (const item of output.slice(offset, offset + limit)) {
			matches.push({ ...item, path: join(workspaceRoot, item.path) });
		}

		this.#operations.push({ kind: "search", path: entry.path, value: query });
		const nextCursor: string | undefined = offset + limit < output.length ? String(offset + limit) : undefined;
		return Promise.resolve({
			status: "ok", directory: path, matches, ...(nextCursor === undefined ? {} : { nextCursor }),
		});
	}

	/**
	 * 在副本预演补丁，执行时重新验证上下文再交回共享目录树
	 * @param workspaceRoot 供真实会话校验范围的虚拟根目录
	 * @param patch 模型提交的版本化补丁格式
	 */
	#preparePatch(workspaceRoot: string, patch: string): Promise<TPreparedPatch> {
		const paths: string[] = [];
		try {
			for (const { path } of patchWorkspace(structuredClone(this.#tree), patch)) {
				paths.push(join(workspaceRoot, path));
			}
		} catch (error) {
			return Promise.resolve(failure(error));
		}

		/**
		 * 把已授权补丁提交到该轮共享内存工作区
		 * @param scope 当前获准的执行范围
		 * @param signal 工具调用中止信号
		 */
		const apply: (scope: TWriteScope, signal: AbortSignal) => Promise<TApplyPatchResult> =
			(scope: TWriteScope, signal: AbortSignal): Promise<TApplyPatchResult> => {
				signal.throwIfAborted();
				if (scope !== "workspace") {
					return Promise.resolve({ status: "denied", message: "模拟评估仅支持工作区写入。" });
				}

				const next: IMockDirectory = structuredClone(this.#tree);
				try {
					const operations: IWorkspaceOperation[] = patchWorkspace(next, patch);
					this.#tree = next;
					this.#operations.push(...operations);
					return Promise.resolve({ status: "applied", applied: paths, conflicts: [] });
				} catch (error) {
					return Promise.resolve(failure(error));
				}
			};

		return Promise.resolve({ status: "prepared", paths, apply });
	}

	/**
	 * 模拟运行用例预定义的测试命令，其他命令和源码从不执行
	 * @param request 已解析的命令和工作目录
	 * @param onOutput 提供给执行会话的输出接收器
	 * @param signal 启动取消信号
	 */
	#start(
		request: ILaunchRequest, onOutput: Parameters<ICommandBackend["start"]>[1], signal: AbortSignal,
	): Promise<TBackendStart> {
		signal.throwIfAborted();
		const cwd: string = workspacePath(request.workspaceRoot, request.cwd);
		const command: string | undefined = request.action.kind === "command" ? request.action.command.trim() : undefined;
		/**
		 * 查找当前用例允许执行的命令和工作目录对
		 * @param item 用例提供的测试夹具
		 */
		function matches(item: IMockTestCommand): boolean {
			return item.command === command && item.cwd === cwd;
		}

		const fixture: IMockTestCommand | undefined = this.#commands.find(matches);
		if (fixture === undefined) {
			return Promise.resolve({ status: "unavailable", message: "评估用例未定义这条测试命令。" });
		}

		const { path, text }: IMockTestCommand["requires"] = fixture.requires;
		let passed: boolean;
		try {
			passed = lookup(this.#tree, path).node === text;
		} catch {
			passed = false;
		}

		if (passed) {
			this.#operations.push({ kind: "test", path: cwd, value: fixture.command });
		}

		onOutput(passed ? "stdout" : "stderr", new TextEncoder().encode(passed ? "测试通过\n" : "测试未通过\n"));
		return Promise.resolve({
			status: "started", shell: "mock-shell", process: {
				exited: Promise.resolve<TBackendExit>({ status: "exited", exitCode: passed ? 0 : 1 }),
				writeStdin: noInput, closeStdin: noInput, stop: noInput,
			},
		});
	}
}
