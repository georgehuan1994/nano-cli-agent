import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";

import type { IHistoryCommit } from "../context/sessionHistory.js";
import type { IExecutionReport, ILaunchRequest } from "../execution/types.js";
import type { ICallReference } from "../modelRequests.js";
import { recoverSession } from "./recovery.js";
import { type ISessionReview, sessionReview } from "./review.js";
import {
	type ISessionJournal, type ISessionWorkspace, readSessionWorkspace, SessionStore, type TSessionEventData,
} from "./store.js";
import { ConversationTimeline, toolPreview, toolReceipt } from "./timeline.js";
import { findWorkspaceGit } from "./workspace.js";

interface IStoreFixture {
	/** 夹具的唯一临时目录 */
	readonly root: string;
	/** SessionStore 的独立状态目录 */
	readonly state: string;
	/** 测试所用的真实执行根 */
	readonly workspace: ISessionWorkspace;
	/** 与该目录匹配的存储实例 */
	readonly store: SessionStore;
}

/**
 * 创建独立的状态目录和普通执行目录
 * @param context 测试清理钩子归属的上下文
 */
async function createFixture(context: TestContext): Promise<IStoreFixture> {
	const root: string = await realpath(await mkdtemp(join(tmpdir(), "nca-session-store-")));
	const state: string = join(root, "state");
	const executionRoot: string = join(root, "work");
	await mkdir(executionRoot);

	/** 删除夹具创建的目录及其会话 */
	async function cleanup(): Promise<void> {
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	}

	context.after(cleanup);
	return { root, state, workspace: { executionRoot }, store: new SessionStore(state) };
}

/**
 * 写入完整轮次、晚到的作业结果，并从另一实例核对结构和归属
 * @param context 测试临时文件的清理上下文
 */
async function restoreSession(context: TestContext): Promise<void> {
	const { state, workspace, store }: IStoreFixture = await createFixture(context);
	const createdIn: ISessionWorkspace = { ...workspace, gitRoot: workspace.executionRoot, branch: "main", head: "a" };
	const first: ISessionJournal = await store.create(createdIn);
	const report: IExecutionReport = {
		sessionId: "job-1", scope: "workspace", cwd: workspace.executionRoot, description: "检查夹具", inputMode: "none",
		startedAt: 1, status: "exited", startCursor: 0, endCursor: 0, durationMs: 15.5, exitCode: 0,
		output: { startCursor: 0, nextCursor: 0, endCursor: 0, expired: false, truncated: false, chunks: [] },
	};
	const request: ILaunchRequest = {
		workspaceRoot: workspace.executionRoot, cwd: workspace.executionRoot, description: report.description,
		scope: report.scope, inputMode: report.inputMode, action: { kind: "command", command: "pnpm test" },
	};
	const history: IHistoryCommit = {
		serial: 1, turn: 1, checkpoint: { summary: "", through: 0 }, entries: [{
			id: "m1", turn: 1, message: { role: "user", content: "测试\n中文标题" },
			items: [{ id: "m1", turn: 1, role: "user", text: "测试\n中文标题", truncated: false }],
		}],
	};
	try {
		first.append({ type: "turn.started", turnId: "turn-1", prompt: "测试\n中文标题" });
		first.append({
			type: "operation.started", turnId: "turn-1", operationId: "exec-1", tool: "execCommand",
			target: { tool: "execCommand", request },
		});
		first.append({ type: "turn.finished", turnId: "turn-1", status: "completed", text: "已运行", history });
		first.append({ type: "job.finished", turnId: "turn-1", operationId: "exec-1", result: report });
		first.append({
			type: "operation.finished", turnId: "turn-1", operationId: "exec-1", result: { status: "running" },
		});
	} finally {
		await first.close();
	}

	const switched: ISessionWorkspace = { ...createdIn, branch: "topic", head: "b" };
	const otherStore: SessionStore = new SessionStore(state);
	const second: ISessionJournal = await otherStore.open(switched, first.id);
	try {
		assert.equal(second.readOnlyReason, undefined);
		assert.deepEqual(second.events, first.events);
		assert.deepEqual(second.events[3]?.data, {
			type: "turn.finished", turnId: "turn-1", status: "completed", text: "已运行", history,
		});
		const review: ISessionReview = sessionReview(recoverSession(second.events), new Set(["turn-1"]), undefined);
		assert.partialDeepStrictEqual(review.current?.verifications, [{
			label: "pnpm test", cwd: workspace.executionRoot, status: "passed", previousRun: true, exitCode: 0,
			endedAt: second.events[4]?.at,
		}]);
		assert.equal(second.events[0]?.version, 1);
		const legacy: ConversationTimeline = new ConversationTimeline(second.events);
		assert.equal(legacy.items.length, 3);
		assert.partialDeepStrictEqual(legacy.items[1], {
			role: "tool", target: "pnpm test", receipt: { state: "passed", exitCode: 0 },
		});
		assert.partialDeepStrictEqual(legacy.items[2], { role: "assistant", content: "已运行" });
		const continued: ReturnType<ISessionJournal["append"]> = second.append({
			type: "turn.started", turnId: "turn-2", prompt: "继续",
			references: [{ path: "检查 文件.txt", startLine: 1, endLine: 2, resolvedThroughLine: 2, truncated: false }],
		});
		assert.equal(continued.seq, 7);
		assert.equal(continued.version, 2);
	} finally {
		await second.close();
	}

	assert.deepEqual(await otherStore.list(switched), [{
		id: first.id, title: "测试 中文标题", updatedAt: second.events.at(-1)?.at, branch: "main", incomplete: true,
	}]);
	const subdir: ISessionWorkspace = { ...switched, executionRoot: join(workspace.executionRoot, "child") };
	assert.deepEqual(await otherStore.list(subdir), []);
	await assert.rejects(otherStore.open(subdir, first.id), /不属于当前执行根/u);
	await assert.rejects(otherStore.open(workspace, "../state"), /找不到指定会话/u);
}

/**
 * 列表只包含已开始的会话，保留旧版空日志供直接按 ID 查看
 * @param context 管理各类会话的独立状态目录
 */
async function omitLegacyEmptySession(context: TestContext): Promise<void> {
	const { state, workspace, store }: IStoreFixture = await createFixture(context);
	const empty: ISessionJournal = await store.create(workspace);
	await empty.close();
	const log: string = join(state, empty.id, "events.jsonl");
	const original: Buffer = await readFile(log);
	assert.deepEqual(await store.list(workspace), []);

	const interrupted: ISessionJournal = await store.create(workspace);
	try {
		interrupted.append({ type: "turn.started", turnId: "one", prompt: "恢复中断任务" });
	} finally {
		await interrupted.close();
	}

	const failed: ISessionJournal = await store.create(workspace);
	try {
		failed.append({ type: "turn.started", turnId: "one", prompt: "恢复失败任务" });
		failed.append({ type: "turn.finished", turnId: "one", status: "failed", text: "网关失败" });
	} finally {
		await failed.close();
	}

	assert.deepEqual(new Set(await store.list(workspace)), new Set([
		{ id: failed.id, title: "恢复失败任务", updatedAt: failed.events.at(-1)?.at, branch: undefined, incomplete: true },
		{
			id: interrupted.id, title: "恢复中断任务", updatedAt: interrupted.events.at(-1)?.at,
			branch: undefined, incomplete: true,
		},
	]));
	assert.deepEqual(await readFile(log), original);
	const previous: ISessionJournal = await store.open(workspace, empty.id);
	try {
		assert.deepEqual(previous.events, empty.events);
	} finally {
		await previous.close();
	}
}

/**
 * 匹配修复时留下的字节级备份文件
 * @param name 当前会话目录中的一项文件名
 */
function matchTailBackup(name: string): boolean {
	return /^events\.jsonl\.tail-.*\.bak$/u.test(name);
}

/**
 * 只有独占者能备份并移除缺少换行的尾行，完整前缀始终可见
 * @param context 注册临时会话目录清理的上下文
 */
async function repairTruncatedTail(context: TestContext): Promise<void> {
	const { state, workspace, store }: IStoreFixture = await createFixture(context);
	const writer: ISessionJournal = await store.create(workspace);
	const directory: string = join(state, writer.id);
	const log: string = join(directory, "events.jsonl");
	const tail: Buffer = Buffer.concat([Buffer.from("{\"prompt\":\"", "utf8"), Buffer.from([0xf0, 0x9f])]);
	let snapshot: Buffer;
	try {
		writer.append({ type: "turn.started", turnId: "one", prompt: "查文件" });
		await appendFile(log, tail);
		snapshot = await readFile(log);
		const reader: ISessionJournal = await new SessionStore(state).open(workspace, writer.id);
		try {
			assert.match(reader.readOnlyReason ?? "", /另一个终端/u);
			assert.deepEqual(reader.events, writer.events);

			/** 向只读句柄提交事件会抛出当前占用原因 */
			function attemptAppend(): void {
				reader.append({ type: "turn.started", turnId: "two", prompt: "不写" });
			}

			assert.throws(attemptAppend, /只能查看/u);
			assert.deepEqual(await readFile(log), snapshot);
			assert.deepEqual(await readdir(directory), ["events.jsonl"]);
		} finally {
			await reader.close();
		}
	} finally {
		await writer.close();
	}

	const recovered: ISessionJournal = await store.open(workspace, writer.id);
	try {
		assert.equal(recovered.readOnlyReason, undefined);
		assert.deepEqual(await readFile(log), snapshot.subarray(0, snapshot.length - tail.length));
		const backup: string | undefined = (await readdir(directory)).find(matchTailBackup);
		assert.ok(backup !== undefined);
		assert.deepEqual(await readFile(join(directory, backup)), tail);
		assert.equal(recovered.append({ type: "turn.started", turnId: "two", prompt: "继续" }).seq, 3);
	} finally {
		await recovered.close();
	}
}

/**
 * 验证日志完整行损坏或格式版本超前时都不会覆盖原字节
 * @param context 管理临时修改日志的测试上下文
 */
async function keepDamagedLog(context: TestContext): Promise<void> {
	const { state, workspace, store }: IStoreFixture = await createFixture(context);
	const writer: ISessionJournal = await store.create(workspace);
	const directory: string = join(state, writer.id);
	const log: string = join(directory, "events.jsonl");
	try {
		writer.append({ type: "turn.started", turnId: "one", prompt: "首条输入" });
		writer.append({ type: "turn.finished", turnId: "one", status: "failed", text: "模拟失败" });
	} finally {
		await writer.close();
	}

	const [created, started, finished]: string[] = (await readFile(log, "utf8")).trimEnd().split("\n");
	assert.ok(created !== undefined && started !== undefined && finished !== undefined);
	const future: string = started.replace("\"version\":1", "\"version\":6");
	const badReference: string = JSON.stringify({
		...writer.events[1], data: { type: "operation.finished", turnId: "one", operationId: "missing", result: {} },
	});
	const inputs: readonly [string, RegExp][] = [
		[`${created}\nmissing-json\n${finished}\n`, /第 2 行损坏/u],
		[`${created}\n${badReference}\n${finished}\n`, /第 2 行损坏/u],
		[`${created}\n${future}\n${finished}\n`, /较新的版本 6/u],
		[`${created}\n${future}`, /较新的版本 6/u],
	];
	for (const [simulatedLog, reason] of inputs) {
		await writeFile(log, simulatedLog, "utf8");
		const readonly: ISessionJournal = await store.open(workspace, writer.id);
		try {
			assert.match(readonly.readOnlyReason ?? "", reason);
			assert.deepEqual(readonly.events, writer.events.slice(0, 1));
			assert.equal(await readFile(log, "utf8"), simulatedLog);
			assert.deepEqual(await readdir(directory), ["events.jsonl"]);
		} finally {
			await readonly.close();
		}
	}
}

/**
 * 验证新格式只能按匹配的首行身份查看，不回放新版本事件
 * @param context 管理暂存的较新日志
 */
async function openFutureSession(context: TestContext): Promise<void> {
	const { state, workspace, store }: IStoreFixture = await createFixture(context);
	const writer: ISessionJournal = await store.create(workspace);
	await writer.close();
	const log: string = join(state, writer.id, "events.jsonl");
	const original: string = await readFile(log, "utf8");
	const future: string = original.replace("\"version\":1", "\"version\":6");
	await writeFile(log, future, "utf8");
	const reader: ISessionJournal = await store.open(workspace, writer.id);
	try {
		assert.deepEqual(reader.events, []);
		assert.match(reader.readOnlyReason ?? "", /较新的版本 6/u);
		assert.equal(await readFile(log, "utf8"), future);
		assert.equal((await store.list(workspace))[0]?.id, writer.id);
		await assert.rejects(store.open({ executionRoot: join(workspace.executionRoot, "other") }, writer.id), /不属于/u);
	} finally {
		await reader.close();
	}

	await writeFile(log, future.replace(writer.id, "wrong-id"), "utf8");
	await assert.rejects(store.open(workspace, writer.id), /无法读取/u);
	assert.deepEqual(await store.list(workspace), []);

	const mixed: string = `${original}${JSON.stringify({ version: 6, seq: 2, sessionId: writer.id })}\n`;
	await writeFile(log, mixed, "utf8");
	assert.equal((await store.list(workspace))[0]?.id, writer.id);
	const mixedReader: ISessionJournal = await store.open(workspace, writer.id);
	try {
		assert.deepEqual(mixedReader.events, writer.events);
		assert.match(mixedReader.readOnlyReason ?? "", /较新的版本 6/u);
		assert.equal(await readFile(log, "utf8"), mixed);
	} finally {
		await mixedReader.close();
	}
}

/**
 * 验证非法引用在写入前被拒绝，后续合法事件仍可保存
 * @param context 隔离记录引用测试的状态目录
 */
async function rejectInvalidOrder(context: TestContext): Promise<void> {
	const { workspace, store }: IStoreFixture = await createFixture(context);
	const journal: ISessionJournal = await store.create(workspace);
	const started: TSessionEventData = { type: "turn.started", turnId: "one", prompt: "检查引用" };
	const finished: TSessionEventData = { type: "turn.finished", turnId: "one", status: "failed", text: "失败" };
	try {
		journal.append(started);
		const invalid: readonly TSessionEventData[] = [
			started, { ...finished, status: "completed" },
			{ type: "operation.finished", turnId: "one", operationId: "unknown", result: {} },
			{ ...finished, turnId: "unstarted" },
		];
		for (const event of invalid) {
			assert.throws(journal.append.bind(journal, event), /会话日志/u);
		}

		assert.equal(journal.append(finished).seq, 3);
		assert.throws(journal.append.bind(journal, finished), /重复终态/u);
		assert.equal(journal.events.length, 3);
		assert.equal(journal.events.at(-1)?.data.type, "turn.finished");
	} finally {
		await journal.close();
	}
}

/**
 * 模拟崩溃后从独立进程接手，IPC 不遗留需要手动删除的占用记录
 * @param context 测试临时文件的清理上下文
 */
async function releaseAfterCrash(context: TestContext): Promise<void> {
	const { state, workspace, store }: IStoreFixture = await createFixture(context);
	const runner: string = `
		import { SessionStore } from ${JSON.stringify(new URL("./store.ts", import.meta.url).href)};
		const session = await new SessionStore(process.argv[1]).create({ executionRoot: process.argv[2] });
		session.append({ type: "turn.started", turnId: "interrupted", prompt: "断点夹具" });
		process.stdout.write(session.id + "\\n");
		setInterval(() => {}, 1000);
	`;
	const child: ChildProcess = spawn(process.execPath, [
		"--import", import.meta.resolve("tsx"), "--input-type=module", "--eval", runner, state, workspace.executionRoot,
	], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
	const exit: Promise<unknown[]> = once(child, "exit");
	let id: string;
	try {
		assert.ok(child.stdout);
		const next: unknown = await Promise.race([
			once(child.stdout, "data", { signal: AbortSignal.timeout(8_000) }), exit,
		]);
		assert.ok(Array.isArray(next) && Buffer.isBuffer(next[0]));
		id = String(next[0]).trim();
		const occupied: ISessionJournal = await store.open(workspace, id);
		try {
			assert.match(occupied.readOnlyReason ?? "", /另一个终端/u);
			assert.equal(occupied.events[1]?.data.type, "turn.started");
		} finally {
			await occupied.close();
		}
	} finally {
		child.kill("SIGKILL");
		await exit;
	}

	const resumed: ISessionJournal = await store.open(workspace, id);
	try {
		assert.equal(resumed.readOnlyReason, undefined);
		assert.equal(resumed.append({ type: "turn.started", turnId: "new", prompt: "恢复" }).seq, 3);
	} finally {
		await resumed.close();
	}
}

/**
 * 在临时目录构造真实 Git 工作树并快照其执行根、分支和提交
 * @param context 管理临时 Git 仓库的测试上下文
 */
async function identifyGitWorkspace(context: TestContext): Promise<void> {
	const { root, workspace }: IStoreFixture = await createFixture(context);
	const git: string = "git";
	const cwd: string = workspace.executionRoot;
	assert.deepEqual(await readSessionWorkspace(cwd), workspace);
	execFileSync(git, ["init", "--initial-branch", "main", "--quiet"], { cwd });
	assert.deepEqual(await readSessionWorkspace(cwd), { ...workspace, gitRoot: cwd, branch: "main", head: undefined });
	execFileSync(git, [
		"-c", "user.name=nca-test", "-c", "user.email=test@example.invalid",
		"commit", "--quiet", "--allow-empty", "-m", "fixture",
	], { cwd });
	const worktree: string = join(root, "linked");
	execFileSync(git, ["worktree", "add", "--quiet", "--detach", worktree, "HEAD"], { cwd });
	const subdir: string = join(worktree, "nested");
	await mkdir(subdir);
	const main: ISessionWorkspace = await readSessionWorkspace(cwd);
	const linked: ISessionWorkspace = await readSessionWorkspace(subdir);
	assert.ok(main.head !== undefined);
	assert.deepEqual(linked, { executionRoot: subdir, gitRoot: worktree, branch: undefined, head: main.head });
}

/**
 * 跳过执行根和相对 PATH 中的假程序，只按确认过的绝对目录启动
 * @param context 创建和清理独立 PATH 夹具
 */
async function locateGitOutsideWorkspace(context: TestContext): Promise<void> {
	const { root, workspace }: IStoreFixture = await createFixture(context);
	const name: string = process.platform === "win32" ? "git.exe" : "git";
	const trusted: string = join(root, "Git bin");
	const nested: string = join(workspace.executionRoot, "nested");
	await mkdir(trusted);
	await mkdir(nested);
	await mkdir(join(workspace.executionRoot, ".git"));
	await writeFile(join(workspace.executionRoot, name), "workspace sentinel", { mode: 0o755 });
	await writeFile(join(trusted, name), "PATH sentinel", { mode: 0o755 });
	const result: string | undefined = await findWorkspaceGit(nested, {
		PATH: [".", workspace.executionRoot, `"${trusted}"`].join(delimiter),
	});
	assert.equal(result, await realpath(join(trusted, name)));
	const untrusted: NodeJS.ProcessEnv = { PATH: [".", workspace.executionRoot].join(delimiter) };
	assert.equal(await findWorkspaceGit(nested, untrusted), undefined);
}

/**
 * 从同一日志恢复命名、归档和按执行根聚合的列表
 * @param context 测试临时文件的清理上下文
 */
async function restoreSessionPreferences(context: TestContext): Promise<void> {
	const { root, workspace, store }: IStoreFixture = await createFixture(context);
	const first: ISessionJournal = await store.create(workspace);
	/**
	 * 找到改名归档后仍持续使用原标识的会话
	 * @param item 列表返回的会话摘要
	 */
	function findSession(item: Awaited<ReturnType<SessionStore["list"]>>[number]): boolean {
		return item.id === first.id;
	}

	try {
		first.append({ type: "turn.started", turnId: "turn", prompt: "原始标题" });
		assert.equal(first.append({
			type: "session.preferences", preferences: { title: "跨平台标题", archived: true },
		}).version, 3);
		first.append({ type: "turn.finished", turnId: "turn", status: "cancelled", text: "已取消" });
		assert.equal(first.events.at(-1)?.version, 3);
	} finally {
		await first.close();
	}

	const firstRoot: ISessionJournal = await store.create(workspace);
	try {
		firstRoot.append({ type: "turn.started", turnId: "first", prompt: "同一个项目" });
	} finally {
		await firstRoot.close();
	}

	const other: ISessionWorkspace = { executionRoot: join(root, "other") };
	await mkdir(other.executionRoot);
	const otherRoot: ISessionJournal = await store.create(other);
	try {
		otherRoot.append({ type: "turn.started", turnId: "second", prompt: "不同项目" });
	} finally {
		await otherRoot.close();
	}

	assert.deepEqual(await store.list(other), [{
		id: otherRoot.id, title: "不同项目", updatedAt: otherRoot.events.at(-1)?.at, incomplete: true, branch: undefined,
	}]);
	assert.partialDeepStrictEqual((await store.list(workspace)).find(findSession), { title: "跨平台标题", archived: true });
	const recent: Awaited<ReturnType<SessionStore["recentProjects"]>> = await store.recentProjects();
	const recentRoots: Set<string> = new Set();
	for (const project of recent) {
		recentRoots.add(project.executionRoot);
	}

	assert.deepEqual(recentRoots, new Set([workspace.executionRoot, other.executionRoot]));
	assert.equal(recent.length, 2);
	const reopened: ISessionJournal = await store.open(workspace, first.id);
	try {
		reopened.append({ type: "session.preferences", preferences: { archived: false } });
	} finally {
		await reopened.close();
	}

	const active: Awaited<ReturnType<SessionStore["list"]>>[number] | undefined = (await store.list(workspace))
		.find(findSession);
	assert.ok(active);
	assert.equal(active.title, "跨平台标题");
	assert.equal(active.archived, undefined);
}

/**
 * 在旧日志上按需升级并核对新版调用、尝试和操作的跨事件引用
 * @param context 使用真实 JSONL 文件和独占写入句柄
 */
async function resumeMixedVersions(context: TestContext): Promise<void> {
	const { workspace, store }: IStoreFixture = await createFixture(context);
	const writer: ISessionJournal = await store.create(workspace);
	const finished: TSessionEventData = {
		type: "turn.finished", turnId: "new", status: "failed", text: "断流",
		budget: { requests: 2, activeMs: 15, approvalWaitMs: 0 },
		attempts: [
			{ attemptId: 1, stepId: 1, kind: "model", httpStatus: 429, waitMs: 1 },
			{ attemptId: 2, stepId: 1, kind: "model", httpStatus: 200, waitMs: 2, finishReason: "tool-calls",
				calls: [{ toolCallId: "patch", toolName: "applyPatch", outcome: "returned" }] },
			{ attemptId: 3, stepId: 2, kind: "search-http", waitMs: 5 },
		],
	};
	try {
		assert.equal(writer.events[0]?.version, 1);
		writer.append({ type: "turn.started", turnId: "old", prompt: "旧记录" });
		assert.equal(writer.append({
			type: "turn.finished", turnId: "old", status: "failed", text: "暂停",
			budget: { requests: 0, activeMs: 0, approvalWaitMs: 0 },
		}).version, 2);
		assert.equal(writer.append({ type: "session.preferences", preferences: { title: "混合版本" } }).version, 3);
		assert.equal(writer.append({
			type: "turn.started", turnId: "new", inputId: "same", prompt: "继续",
		}).version, 4);
		writer.append({ type: "operation.started", turnId: "new", operationId: "write", tool: "applyPatch",
			call: { stepId: 1, attemptId: 2, index: 0, toolCallId: "patch" }, target: {} });
		const invalid: TSessionEventData[] = [
			{ type: "turn.started", turnId: "copy", inputId: "same", prompt: "重复" },
			{ ...finished, attempts: [] },
			{ ...finished, budget: undefined, attempts: [{ stepId: 1, attemptId: 1, kind: "model", waitMs: 1 }] },
			{ ...finished, attempts: [{ stepId: 1, attemptId: 2, kind: "model", waitMs: 2 }] },
		];
		for (const event of invalid) {
			assert.throws(writer.append.bind(writer, event), /会话日志/u);
		}

		writer.append(finished);
		writer.append({ type: "operation.finished", turnId: "new", operationId: "write", result: { status: "applied" } });
	} finally {
		await writer.close();
	}

	const reopened: ISessionJournal = await store.open(workspace, writer.id);
	try {
		assert.equal(reopened.readOnlyReason, undefined);
		assert.deepEqual(reopened.events, writer.events);
		assert.equal(reopened.events.at(-1)?.version, 4);
		assert.equal(recoverSession(reopened.events).turns[1]?.effects.get("write")?.call?.attemptId, 2);
	} finally {
		await reopened.close();
	}
}

const gitAvailable: boolean = spawnSync("git", ["--version"], { stdio: "ignore", windowsHide: true }).status === 0;
void test("SessionStore 从 v1 到 v4 混合恢复并拒绝重复输入及错配的 attemptId", resumeMixedVersions);
void test("SessionStore 恢复完整消息和晚到的 job.finished，并隔离执行根", restoreSession);
void test("SessionStore 隐藏只有 session.created 的旧会话，保留已开始的中断和失败会话", omitLegacyEmptySession);
void test("SessionStore 只有持有独占 IPC 的日志能备份并修复截断尾行", repairTruncatedTail);
void test("SessionStore 发现损坏 JSONL 或较新版本时保留原日志并打开只读前缀", keepDamagedLog);
void test("SessionStore 根据兼容的 session.created 身份只读打开未来版本", openFutureSession);
void test("SessionStore 拒绝重复终态、无效操作引用和缺少 history 的成功轮次", rejectInvalidOrder);
void test("SessionStore 在独立进程强退后释放 IPC 并接续下一条事件", releaseAfterCrash);
void test("SessionStore 用 v3 日志恢复标题和归档并按执行根去重最近项目", restoreSessionPreferences);
void test("readSessionWorkspace 区分普通目录、Git 分支和链接 worktree", { skip: !gitAvailable }, identifyGitWorkspace);
void test("findWorkspaceGit 忽略当前执行根及 PATH 的相对目录", locateGitOutsideWorkspace);

/**
 * 分别在派发前和文件已写但收据缺失时重开同一工作区
 * @param context 临时会话与文件生命周期
 */
async function recoverToolBoundary(context: TestContext): Promise<void> {
	const { workspace, store }: IStoreFixture = await createFixture(context);
	const path: string = join(workspace.executionRoot, "fixture.txt");
	for (const applied of [false, true]) {
		await writeFile(path, "原文");
		const writer: ISessionJournal = await store.create(workspace);
		const turnId: string = "one";
		const call: ICallReference = { index: 0, attemptId: 1, stepId: 1, toolCallId: "patch-id" };
		try {
			writer.append({ type: "turn.started", turnId, prompt: "替换文件" });
			assert.equal(writer.append({
				type: "tool.started", turnId, tool: "applyPatch", call,
				lead: "先更新正文", input: "请求更新", target: "fixture.txt",
			}).version, 5);
			if (applied) {
				writer.append({
					type: "operation.started", turnId, call, tool: "applyPatch", operationId: "edit",
					target: { tool: "applyPatch", scope: "workspace", paths: [path] },
				});
				await writeFile(path, "用户现场");
			}
		} finally {
			await writer.close();
		}

		const reader: ISessionJournal = await store.open(workspace, writer.id);
		try {
			const view: ConversationTimeline = new ConversationTimeline(reader.events);
			assert.equal(view.items.length, 4);
			assert.partialDeepStrictEqual(view.items[0], { role: "user", content: "替换文件" });
			assert.partialDeepStrictEqual(view.items[1], { role: "assistant", content: "先更新正文" });
			const item: typeof view.items[number] | undefined = view.items[2];
			assert.ok(item?.role === "tool");
			assert.equal(item.uncertain, true);
			assert.equal(item.receipt, undefined);
			assert.equal(item.operationId, applied ? "edit" : undefined);
			assert.equal(view.items[3]?.role, "cancelled");
			assert.equal(await readFile(path, "utf8"), applied ? "用户现场" : "原文");
			assert.equal(recoverSession(reader.events).turns.length, 1);
			assert.equal(reader.events.length, applied ? 4 : 3);
		} finally {
			await reader.close();
		}
	}
}

/** 区分未确定与已确认的失败，并检查输入和输出的留存上限 */
function boundToolReceipt(): void {
	for (const status of ["denied", "cancelled", "spawn_failed", "timed_out", "unavailable", "not_found"] as const) {
		assert.equal(toolReceipt("execCommand", { status }).state, status);
	}

	assert.equal(toolReceipt("execCommand", { status: "stopped" }).state, "cancelled");
	assert.equal(toolReceipt("execCommand", { status: "exited" }).state, "uncertain");
	assert.equal(toolReceipt("execCommand", { status: "exited", exitCode: 9 }).state, "failed");
	assert.doesNotMatch(toolPreview("writeStdin", { sessionId: "x", chars: "不可保存" }).input, /不可保存/u);
	const preview: string = toolPreview("readFile", { path: "文".repeat(10_000) }).input;
	assert.ok(preview.length <= 4_096);
	const output: string = toolReceipt("readFile", "首段" + "🙂".repeat(20_000) + "结束").output;
	assert.ok(output.length <= 12_288);
	assert.match(output, /^首段.*预览已截断.*结束$/su);
	assert.equal(Buffer.from(output).toString(), output);
}

void test("SessionStore v5 在派发前及写入后丢失收据时只恢复待核实的原工具行", recoverToolBoundary);
void test("ConversationTimeline 区分失败状态、隐藏 stdin 并保留有界 Unicode 首尾", boundToolReceipt);
