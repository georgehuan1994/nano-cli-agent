import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { ExecutionSession, type IHostApproval, type THostApprover } from "./session.js";
import type {
	IExecutionBackend, IExecutionCallContext, IFileBackend, IRecordedExecution, IResolvePathRequest, TApplyPatchResult,
	TExecutionIntent, TListFilesResult, TPreparedPatch, TReadFileResult, TRecordedExecutionResult, TResolvedPath,
	TSearchFilesResult, TWriteScope,
} from "./types.js";

const WORKSPACE: string = join(tmpdir(), "nano-fake-file-session", "workspace");
const OUTSIDE: string = join(tmpdir(), "nano-fake-file-session", "workspace-backup");
const DEVICE_PATH: string = "\\\\.\\NUL";

/** 测试夹具拒绝意外的后端调用 */
function unexpectedCall(): never {
	return assert.fail("调用了未配置的假后端方法");
}

/**
 * 用纯内存模拟路径解析，包括 Windows 设备和未获准的重解析点
 * @param request 工作区根、原始路径和目标类型
 * @param signal 本次调用仍有效的信号
 */
function resolveFakePath(request: IResolvePathRequest, signal: AbortSignal): Promise<TResolvedPath> {
	signal.throwIfAborted();
	assert.equal(request.workspaceRoot, WORKSPACE);
	if (request.path === DEVICE_PATH) {
		return Promise.resolve({ status: "denied", message: "设备路径不可用" });
	}

	if (request.path === "link/private.txt") {
		return Promise.resolve({ status: "denied", message: "未确认的重解析点" });
	}

	if (request.path === "unconfirmed.txt") {
		return Promise.resolve({ status: "resolved", path: "unexpected-relative-path.txt" });
	}

	return Promise.resolve({ status: "resolved", path: resolve(request.workspaceRoot, request.path) });
}

/**
 * 为文件会话提供假后端，禁止启动真实或假进程
 * @param methods 当前测试启用的文件操作
 */
function createBackend(methods: Partial<IFileBackend>): IExecutionBackend {
	return {
		commands: { start: unexpectedCall },
		resolvePath: resolveFakePath,
		files: {
			listFiles: unexpectedCall, readFile: unexpectedCall, searchFiles: unexpectedCall, preparePatch: unexpectedCall,
			...methods,
		},
	};
}

/** 验证文件读取遵守实际路径和默认分页参数，并保持二进制响应 */
async function readExternalAndBinary(): Promise<void> {
	const externalFile: string = join(OUTSIDE, "guide.txt");
	const binaryFile: string = join(WORKSPACE, "asset.bin");
	/**
	 * 按精确的规范路径返回文本页或二进制类型
	 * @param request 解析后的文件及读取区间
	 */
	function readFile(request: Parameters<IFileBackend["readFile"]>[0]): Promise<TReadFileResult> {
		assert.equal(request.workspaceRoot, WORKSPACE);
		if (request.path === externalFile) {
			assert.deepEqual(request, { workspaceRoot: WORKSPACE, path: externalFile, startLine: 1, maxLines: 100 });
			return Promise.resolve({
				status: "ok", path: externalFile, lines: [{ line: 1, text: "工作区外文本" }], nextLine: 2,
			});
		}

		assert.deepEqual(request, { workspaceRoot: WORKSPACE, path: binaryFile, startLine: 3, maxLines: 7 });
		return Promise.resolve({ status: "binary", path: binaryFile, fileType: "binary", message: "包含非文本字节" });
	}

	const backend: IExecutionBackend = createBackend({ readFile });
	const session: ExecutionSession = new ExecutionSession({
		workspaceRoot: WORKSPACE, backend, approveHost: unexpectedCall,
	});
	assert.deepEqual(await session.readFile({ path: "../workspace-backup/guide.txt" }), {
		status: "ok", path: externalFile, lines: [{ line: 1, text: "工作区外文本" }], nextLine: 2,
	});
	assert.deepEqual(await session.readFile({ path: "a/../asset.bin", startLine: 3, maxLines: 7 }), {
		status: "binary", path: binaryFile, fileType: "binary", message: "包含非文本字节",
	});
	await session.close();
}

/** 验证未授权的设备、重解析点及未解析路径不会交给文件后端 */
async function rejectInvalidPaths(): Promise<void> {
	const backend: IExecutionBackend = createBackend({});
	const session: ExecutionSession = new ExecutionSession({ workspaceRoot: WORKSPACE, backend });
	assert.deepEqual(await session.listFiles({ directory: DEVICE_PATH }), { status: "denied", message: "设备路径不可用" });
	assert.deepEqual(await session.readFile({ path: "link/private.txt" }), { status: "denied", message: "未确认的重解析点" });
	assert.equal((await session.readFile({ path: "unconfirmed.txt" })).status, "unavailable");
	await session.close();
}

/** 确认 listFiles 和 searchFiles 传递字面量查询、默认页长与不透明游标 */
async function pageDirectoryAndSearch(): Promise<void> {
	const path: string = join(WORKSPACE, "guide.txt");
	const literal: string = " [x].+ ";
	/**
	 * 断言目录工具使用固定会话根和默认页长
	 * @param request 已解析的目录和分页选项
	 */
	function listFiles(request: Parameters<IFileBackend["listFiles"]>[0]): Promise<TListFilesResult> {
		assert.equal(request.workspaceRoot, WORKSPACE);
		assert.equal(request.path, WORKSPACE);
		if (request.cursor === undefined) {
			assert.equal(request.limit, 50);
			return Promise.resolve({
				status: "ok", directory: WORKSPACE, entries: [{ path, type: "file" }], nextCursor: "d2",
			});
		}

		assert.equal(request.cursor, "d2");
		assert.equal(request.limit, 1);
		return Promise.resolve({ status: "ok", directory: WORKSPACE, entries: [] });
	}

	/**
	 * 检查搜索按原样传递可解释为正则的字面量，并分页返回匹配结果
	 * @param request 搜索目录、查询原文及页长
	 */
	function searchFiles(request: Parameters<IFileBackend["searchFiles"]>[0]): Promise<TSearchFilesResult> {
		assert.equal(request.workspaceRoot, WORKSPACE);
		assert.equal(request.path, WORKSPACE);
		assert.equal(request.query, literal);
		if (request.cursor === undefined) {
			assert.equal(request.limit, 20);
			return Promise.resolve({
				status: "ok", directory: WORKSPACE, matches: [{ path, text: literal, line: 1 }], nextCursor: "s2",
			});
		}

		assert.equal(request.cursor, "s2");
		assert.equal(request.limit, 1);
		return Promise.resolve({ status: "ok", directory: WORKSPACE, matches: [{ path, text: literal, line: 3 }] });
	}

	const backend: IExecutionBackend = createBackend({ listFiles, searchFiles });
	const session: ExecutionSession = new ExecutionSession({ workspaceRoot: WORKSPACE, backend });
	const listed: TListFilesResult = await session.listFiles({});
	assert.equal(listed.status, "ok");
	assert.deepEqual(listed, {
		status: "ok", directory: WORKSPACE, entries: [{ path, type: "file" }], nextCursor: "d2",
	});
	assert.deepEqual(await session.listFiles({ directory: ".", cursor: listed.nextCursor, limit: 1 }), {
		status: "ok", directory: WORKSPACE, entries: [],
	});
	const page: TSearchFilesResult = await session.searchFiles({ query: literal });
	assert.equal(page.status, "ok");
	assert.equal(page.nextCursor, "s2");
	assert.deepEqual(await session.searchFiles({ query: literal, directory: ".", cursor: page.nextCursor, limit: 1 }), {
		status: "ok", directory: WORKSPACE, matches: [{ path, text: literal, line: 3 }],
	});
	await session.close();
}

/** 验证工作区内的补丁无需宿主审批即可由工作区后端应用 */
async function applyInsideWorkspace(): Promise<void> {
	const path: string = join(WORKSPACE, "guide.txt");
	/**
	 * 记录会话选择的权限并返回已应用的文件
	 * @param scope 获准执行补丁的写入范围
	 */
	function apply(scope: TWriteScope): Promise<TApplyPatchResult> {
		assert.equal(scope, "workspace");
		return Promise.resolve({ status: "applied", applied: [path], conflicts: [] });
	}

	/**
	 * 在写入前核对工作区及补丁原文
	 * @param root 补丁的路径解析起点
	 * @param patch 原始补丁文本
	 */
	function preparePatch(root: string, patch: string): Promise<TPreparedPatch> {
		assert.equal(root, WORKSPACE);
		assert.equal(patch, "更新 guide.txt\n");
		return Promise.resolve({ status: "prepared", paths: [path], apply });
	}

	const backend: IExecutionBackend = createBackend({ preparePatch });
	const session: ExecutionSession = new ExecutionSession({
		workspaceRoot: WORKSPACE, backend, approveHost: unexpectedCall,
	});
	assert.deepEqual(await session.applyPatch({ patch: "更新 guide.txt\n" }), {
		status: "applied", applied: [path], conflicts: [],
	});
	await session.close();
}

/** 验证宿主授权绑定补丁原文和已解析路径，并保留部分成功的冲突结果 */
async function approveOutsideAndKeepConflict(): Promise<void> {
	const inside: string = join(WORKSPACE, "one.txt");
	const outside: string = join(OUTSIDE, "two.txt");
	const patchText: string = "更新 one.txt 与 two.txt\r\n";
	const files: Map<string, string> = new Map([[inside, "旧文本"], [outside, "初始内容"]]);
	const abort: AbortController = new AbortController();
	const observed: TRecordedExecutionResult[] = [];
	let preparations: number = 0;
	let applications: number = 0;
	/**
	 * 确认意图记录对齐授权目标，并在任何应用步骤前获得
	 * @param intent 实际写入范围与目标
	 * @param context 发起补丁的工具调用
	 */
	function recordExecution(intent: TExecutionIntent, context: IExecutionCallContext | undefined): IRecordedExecution {
		assert.deepEqual(intent, { tool: "applyPatch", scope: "host", paths: [inside, outside] });
		assert.equal(context?.toolCallId, "patch-42");
		assert.equal(applications, 0);
		assert.equal(files.get(outside), "已被编辑");

		/**
		 * 接收取消后仍有确切证据的部分写入
		 * @param result 后端确认的修改与冲突
		 */
		function finish(result: TRecordedExecutionResult): void {
			assert.ok(abort.signal.aborted);
			observed.push(result);
		}

		return { finish, settle: unexpectedCall };
	}

	/**
	 * 模拟后端记录预检快照并在每次写入前重新检查
	 * @param root 用户启动时固定的工作区根
	 * @param patch 拟应用的补丁正文
	 */
	function preparePatch(root: string, patch: string): Promise<TPreparedPatch> {
		assert.equal(root, WORKSPACE);
		assert.equal(patch, patchText);
		preparations++;
		const snapshot: string | undefined = files.get(outside);
		/**
		 * 以获准范围修改第一份文件，随后检查第二个目标的快照
		 * @param scope 获准使用的权限
		 * @param signal 写入操作仍有效的信号
		 */
		function apply(scope: TWriteScope, signal: AbortSignal): Promise<TApplyPatchResult> {
			signal.throwIfAborted();
			applications++;
			assert.equal(scope, "host");
			files.set(inside, "已更新");
			assert.notEqual(files.get(outside), snapshot);
			abort.abort();
			return Promise.resolve({
				status: "conflict", applied: [inside], conflicts: [{ path: outside, message: "目标内容已变化" }],
			});
		}

		return Promise.resolve({ status: "prepared", paths: [inside, outside], apply });
	}

	const backend: IExecutionBackend = createBackend({ preparePatch });
	const denied: ExecutionSession = new ExecutionSession({ workspaceRoot: WORKSPACE, backend, recordExecution });
	assert.equal((await denied.applyPatch({ patch: patchText })).status, "denied");
	assert.equal(applications, 0);
	assert.equal(files.get(inside), "旧文本");
	await denied.close();

	/**
	 * 审批时校验解析目标、用户可见的理由与来源，同时模拟外部编辑
	 * @param approval 绑定到具体补丁的不可变宿主请求
	 */
	function approveHost(approval: IHostApproval): ReturnType<THostApprover> {
		assert.equal(preparations, 2);
		assert.equal(applications, 0);
		assert.equal(approval.toolCallId, "patch-42");
		assert.equal(approval.reason, "更新相邻工作区文档");
		assert.equal(approval.action.kind, "patch");
		assert.equal(approval.action.patch, patchText);
		assert.deepEqual(approval.action.paths, [inside, outside]);
		assert.ok(Object.isFrozen(approval.action.paths));
		assert.ok(Object.isFrozen(approval.action));
		files.set(outside, "已被编辑");
		return Promise.resolve("once");
	}

	const session: ExecutionSession = new ExecutionSession({
		workspaceRoot: WORKSPACE, backend, approveHost, recordExecution,
	});
	const result: TApplyPatchResult = await session.applyPatch({ patch: patchText, hostReason: "更新相邻工作区文档" },
		{ toolCallId: "patch-42", abortSignal: abort.signal });
	assert.deepEqual(result, {
		status: "conflict", applied: [inside], conflicts: [{ path: outside, message: "目标内容已变化" }],
	});
	assert.equal(applications, 1);
	assert.equal(files.get(inside), "已更新");
	assert.equal(files.get(outside), "已被编辑");
	assert.deepEqual(observed, [result]);
	assert.equal(session.scope, "workspace");
	await session.close();
}

void test("readFile 解析工作区外的只读目标并保留二进制文件类型", readExternalAndBinary);
void test("listFiles 与 readFile 拒绝设备路径、重解析点及未解析路径", rejectInvalidPaths);
void test("listFiles 和 searchFiles 传递默认页长、字面量和续读游标", pageDirectoryAndSearch);
void test("applyPatch 把工作区内补丁交给同一范围的后端", applyInsideWorkspace);
void test("applyPatch 绑定宿主审批目标并在取消后记录部分写入和冲突", approveOutsideAndKeepConflict);
