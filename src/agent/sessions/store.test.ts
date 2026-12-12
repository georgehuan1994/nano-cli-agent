import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";

import type { IHistoryCommit } from "../context/sessionHistory.js";
import type { IExecutionReport, ILaunchRequest, TApplyPatchResult } from "../execution/types.js";
import type { ICallReference } from "../modelRequests.js";
import { jobReport, modelFinish, modelStart } from "./eventFixtures.js";
import { SESSION_FORMAT_VERSION } from "./events.js";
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
	const request: ILaunchRequest = {
		workspaceRoot: workspace.executionRoot, cwd: workspace.executionRoot, description: "检查夹具",
		scope: "workspace", inputMode: "none", action: { kind: "command", command: "pnpm test" },
	};
	const report: IExecutionReport = jobReport(request, "job-1", 0);
	const call: ICallReference = { stepId: 1, attemptId: 1, index: 0, toolCallId: "verify" };
	const history: IHistoryCommit = {
		serial: 1, turn: 1, checkpoint: { summary: "", through: 0 }, entries: [{
			id: "m1", turn: 1, message: { role: "user", content: "测试\n中文标题" },
			items: [{ id: "m1", turn: 1, role: "user", text: "测试\n中文标题", truncated: false }],
		}],
	};
	const finished: TSessionEventData = {
		...modelFinish("turn-1", "已运行", "completed", [{ toolCallId: "verify", toolName: "execCommand" }]), history,
	};
	try {
		first.append(modelStart("turn-1", "测试\n中文标题"));
		first.append({ type: "tool.started", turnId: "turn-1", tool: "execCommand", call,
			input: "{}", target: "pnpm test" });
		first.append({
			type: "operation.started", turnId: "turn-1", operationId: "exec-1", call,
			target: { tool: "execCommand", request },
		});
		first.append(finished);
		first.append({ type: "job.finished", turnId: "turn-1", operationId: "exec-1", result: report });
		first.append({
			type: "operation.finished", turnId: "turn-1", operationId: "exec-1", result: jobReport(request, "job-1"),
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
		assert.deepEqual(second.events[4]?.data, finished);
		const review: ISessionReview = sessionReview(recoverSession(second.events), new Set(["turn-1"]), undefined);
		assert.partialDeepStrictEqual(review.current?.verifications, [{
			label: "pnpm test", cwd: workspace.executionRoot, status: "passed", previousRun: true, exitCode: 0,
			endedAt: second.events[5]?.at,
		}]);
		for (const event of second.events) {
			assert.equal(event.version, SESSION_FORMAT_VERSION);
		}

		const timeline: ConversationTimeline = new ConversationTimeline(second.events);
		assert.equal(timeline.items.length, 3);
		assert.partialDeepStrictEqual(timeline.items[1], {
			role: "tool", target: "pnpm test", receipt: { state: "passed", exitCode: 0 },
		});
		assert.partialDeepStrictEqual(timeline.items[2], { role: "assistant", content: "已运行" });
		const continued: ReturnType<ISessionJournal["append"]> = second.append({
			...modelStart("turn-2", "继续"),
			references: [{ path: "检查 文件.txt", startLine: 1, endLine: 2, resolvedThroughLine: 2, truncated: false }],
		});
		assert.equal(continued.seq, 8);
		assert.equal(continued.version, SESSION_FORMAT_VERSION);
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
 * 只有创建事件的会话不进入列表，已接纳输入的会话可供继续
 * @param context 管理各类会话的独立状态目录
 */
async function omitEmptySession(context: TestContext): Promise<void> {
	const { state, workspace, store }: IStoreFixture = await createFixture(context);
	const empty: ISessionJournal = await store.create(workspace);
	await empty.close();
	const log: string = join(state, empty.id, "events.jsonl");
	const original: Buffer = await readFile(log);
	assert.deepEqual(await store.list(workspace), []);

	const interrupted: ISessionJournal = await store.create(workspace);
	try {
		interrupted.append(modelStart("one", "恢复中断任务"));
	} finally {
		await interrupted.close();
	}

	const failed: ISessionJournal = await store.create(workspace);
	try {
		failed.append(modelStart("one", "恢复失败任务"));
		failed.append(modelFinish("one", "网关失败", "failed"));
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
		writer.append(modelStart("one", "查文件"));
		await appendFile(log, tail);
		snapshot = await readFile(log);
		const reader: ISessionJournal = await new SessionStore(state).open(workspace, writer.id);
		try {
			assert.match(reader.readOnlyReason ?? "", /另一个终端/u);
			assert.deepEqual(reader.events, writer.events);

			/** 向只读句柄提交事件会抛出当前占用原因 */
			function attemptAppend(): void {
				reader.append(modelStart("two", "不写"));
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
		assert.equal(recovered.append(modelStart("two", "继续")).seq, 3);
	} finally {
		await recovered.close();
	}
}

/**
 * 当前格式的日志完整行损坏时仍保留原字节
 * @param context 管理临时修改日志的测试上下文
 */
async function keepDamagedLog(context: TestContext): Promise<void> {
	const { state, workspace, store }: IStoreFixture = await createFixture(context);
	const writer: ISessionJournal = await store.create(workspace);
	const directory: string = join(state, writer.id);
	const log: string = join(directory, "events.jsonl");
	try {
		writer.append(modelStart("one", "首条输入"));
		writer.append(modelFinish("one", "模拟失败", "failed"));
	} finally {
		await writer.close();
	}

	const [created, started, finished]: string[] = (await readFile(log, "utf8")).trimEnd().split("\n");
	assert.ok(created !== undefined && started !== undefined && finished !== undefined);
	const badReference: string = JSON.stringify({
		...writer.events[1], data: { type: "operation.finished", turnId: "one", operationId: "missing",
			result: { status: "denied", message: "拒绝" } },
	});
	const inputs: readonly [string, RegExp][] = [
		[`${created}\nmissing-json\n${finished}\n`, /第 2 行损坏/u],
		[`${created}\n${badReference}\n${finished}\n`, /第 2 行损坏/u],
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
 * 其他版本的首行、混合日志和未换行尾部均不可打开或自动修复
 * @param context 独立状态目录
 */
async function rejectOtherFormats(context: TestContext): Promise<void> {
	const { state, workspace, store }: IStoreFixture = await createFixture(context);
	const writer: ISessionJournal = await store.create(workspace);
	writer.append(modelStart("first", "当前会话"));
	await writer.close();
	const directory: string = join(state, writer.id);
	const log: string = join(directory, "events.jsonl");
	const original: string = await readFile(log, "utf8");
	for (const version of [1, 2, 3, 4, 5, SESSION_FORMAT_VERSION + 1]) {
		const other: string = JSON.stringify({ ...writer.events[0], version });
		const mixed: string = original + JSON.stringify({ ...writer.events[1], version, seq: 3 });
		for (const content of [other + "\n", mixed, mixed + "\n"]) {
			await writeFile(log, content);
			await assert.rejects(store.open(workspace, writer.id), /会话格式不受支持/u);
			assert.deepEqual(await store.list(workspace), []);
			assert.deepEqual(await store.recentProjects(), []);
			assert.equal(await readFile(log, "utf8"), content);
			assert.deepEqual(await readdir(directory), ["events.jsonl"]);
		}
	}

	// 失败的打开不能遗留独占锁
	await writeFile(log, original);
	const reader: ISessionJournal = await store.open(workspace, writer.id);
	try {
		assert.equal(reader.readOnlyReason, undefined);
		assert.deepEqual(reader.events, writer.events);
	} finally {
		await reader.close();
	}
}

/**
 * 验证非法引用在写入前被拒绝，后续合法事件仍可保存
 * @param context 隔离记录引用测试的状态目录
 */
async function rejectInvalidOrder(context: TestContext): Promise<void> {
	const { workspace, store }: IStoreFixture = await createFixture(context);
	const journal: ISessionJournal = await store.create(workspace);
	const started: TSessionEventData = modelStart("one", "检查引用");
	const finished: TSessionEventData = modelFinish("one", "失败", "failed");
	try {
		journal.append(started);
		const invalid: readonly TSessionEventData[] = [
			started, { ...finished, status: "completed" },
			{ type: "operation.finished", turnId: "one", operationId: "unknown",
				result: { status: "denied", message: "无授权" } },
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
		const start = ${JSON.stringify(modelStart("interrupted", "断点夹具"))};
		session.append(start);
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
		assert.equal(resumed.append(modelStart("new", "恢复")).seq, 3);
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
		first.append(modelStart("turn", "原始标题"));
		assert.equal(first.append({
			type: "session.preferences", preferences: { title: "跨平台标题", archived: true },
		}).version, SESSION_FORMAT_VERSION);
		first.append(modelFinish("turn", "已取消", "cancelled"));
		assert.equal(first.events.at(-1)?.version, SESSION_FORMAT_VERSION);
	} finally {
		await first.close();
	}

	const firstRoot: ISessionJournal = await store.create(workspace);
	try {
		firstRoot.append(modelStart("first", "同一个项目"));
	} finally {
		await firstRoot.close();
	}

	const other: ISessionWorkspace = { executionRoot: join(root, "other") };
	await mkdir(other.executionRoot);
	const otherRoot: ISessionJournal = await store.create(other);
	try {
		otherRoot.append(modelStart("second", "不同项目"));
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
 * 核对当前格式下输入、尝试、工具与执行意图的完整配对
 * @param context 使用真实 JSONL 文件和独占写入句柄
 */
async function verifyCallIdentity(context: TestContext): Promise<void> {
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
		writer.append({ type: "session.preferences", preferences: { title: "配对校验" } });
		writer.append({ ...modelStart("new", "继续"), inputId: "same" });
		const call: ICallReference = { stepId: 1, attemptId: 2, index: 0, toolCallId: "patch" };
		const operation: TSessionEventData = {
			type: "operation.started", turnId: "new", operationId: "write", call,
			target: { tool: "applyPatch", scope: "workspace", paths: ["file.txt"] },
		};
		assert.throws(writer.append.bind(writer, operation), /操作与工具条目身份不符/u);
		writer.append({ type: "tool.started", turnId: "new", tool: "applyPatch", call, input: "{}", target: "file.txt" });
		writer.append(operation);
		const invalid: TSessionEventData[] = [
			{ ...modelStart("copy", "重复"), inputId: "same" },
			{ ...operation, operationId: "duplicate" },
			{ ...operation, operationId: "no-call", call: undefined },
			{ ...finished, attempts: [] },
			{ ...finished, budget: undefined, attempts: [{ stepId: 1, attemptId: 1, kind: "model", waitMs: 1 }] },
			{ ...finished, attempts: [{ stepId: 1, attemptId: 2, kind: "model", waitMs: 2 }] },
		];
		for (const event of invalid) {
			assert.throws(writer.append.bind(writer, event), /会话日志/u);
		}

		writer.append(finished);
		writer.append({ type: "operation.finished", turnId: "new", operationId: "write",
			result: { status: "applied", applied: ["file.txt"], conflicts: [] } });
	} finally {
		await writer.close();
	}

	const reopened: ISessionJournal = await store.open(workspace, writer.id);
	try {
		assert.equal(reopened.readOnlyReason, undefined);
		assert.deepEqual(reopened.events, writer.events);
		assert.equal(reopened.events.at(-1)?.version, SESSION_FORMAT_VERSION);
		assert.equal(recoverSession(reopened.events).turns[0]?.effects.get("write")?.call?.attemptId, 2);
	} finally {
		await reopened.close();
	}
}

const gitAvailable: boolean = spawnSync("git", ["--version"], { stdio: "ignore", windowsHide: true }).status === 0;
void test("SessionStore 拒绝无工具来源的操作、重复输入及错配的 attemptId", verifyCallIdentity);
void test("SessionStore 恢复完整消息和晚到的 job.finished，并隔离执行根", restoreSession);
void test("SessionStore 隐藏只有 session.created 的空会话，保留已开始的中断和失败会话", omitEmptySession);
void test("SessionStore 只有持有独占 IPC 的日志能备份并修复截断尾行", repairTruncatedTail);
void test("SessionStore 发现当前 JSONL 损坏时保留原日志并打开只读前缀", keepDamagedLog);
void test("SessionStore 拒绝非当前版本的 JSONL，列表和最近项目忽略整份日志", rejectOtherFormats);
void test("SessionStore 拒绝重复终态、无效操作引用和缺少 history 的成功轮次", rejectInvalidOrder);
void test("SessionStore 在独立进程强退后释放 IPC 并接续下一条事件", releaseAfterCrash);
void test("SessionStore 用 JSONL 日志恢复标题和归档并按执行根去重最近项目", restoreSessionPreferences);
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
			writer.append(modelStart(turnId, "替换文件"));
			assert.equal(writer.append({
				type: "tool.started", turnId, tool: "applyPatch", call,
				lead: "先更新正文", input: "请求更新", target: "fixture.txt",
			}).version, SESSION_FORMAT_VERSION);
			if (applied) {
				writer.append({
					type: "operation.started", turnId, call, operationId: "edit",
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

/**
 * 补丁预检冲突时没有获准写入的目标，仍需保存失败收据并允许继续对话
 * @param context 隔离会话目录和文件句柄
 */
async function recoverPatchConflict(context: TestContext): Promise<void> {
	const { workspace, store }: IStoreFixture = await createFixture(context);
	const writer: ISessionJournal = await store.create(workspace);
	const turnId: string = "edit";
	const call: ICallReference = { stepId: 1, attemptId: 1, index: 0, toolCallId: "patch" };
	const result: TApplyPatchResult = {
		status: "conflict", applied: [], conflicts: [{ path: "file.txt", message: "未找到原文" }],
	};
	try {
		writer.append(modelStart(turnId, "更新文件"));
		writer.append({ type: "tool.started", turnId, call, tool: "applyPatch", input: "{}", target: "file.txt" });
		writer.append({ type: "operation.started", turnId, call, operationId: "check",
			target: { tool: "applyPatch", scope: "workspace", paths: [] } });
		writer.append({ type: "operation.finished", turnId, operationId: "check", result });
		writer.append(modelFinish(turnId, "补丁冲突", "failed", [{ toolName: "applyPatch", toolCallId: "patch" }]));
	} finally {
		await writer.close();
	}

	const reopened: ISessionJournal = await store.open(workspace, writer.id);
	try {
		assert.deepEqual(reopened.events, writer.events);
		const view: ConversationTimeline = new ConversationTimeline(reopened.events);
		assert.partialDeepStrictEqual(view.items[1], { role: "tool", receipt: { state: "failed" } });
		reopened.append(modelStart("retry", "重新读取文件"));
	} finally {
		await reopened.close();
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

void test("SessionStore v6 在派发前及写入后丢失收据时只恢复待核实的原工具行", recoverToolBoundary);
void test("SessionStore 在 applyPatch 预检冲突时保存空目标与失败收据，重开后可以继续", recoverPatchConflict);
void test("ConversationTimeline 区分失败状态、隐藏 stdin 并保留有界 Unicode 首尾", boundToolReceipt);
