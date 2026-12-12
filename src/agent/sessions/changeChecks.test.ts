import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import type { IOpenAIConfig } from "../../types.js";
import { createPatchEvidence } from "../execution/patchEvidence.js";
import type {
	IExecutionBackend, ILaunchRequest, TApplyPatchResult, TBackendExit, TBackendStart, TOutputChannel,
	TPreparedPatch, TResolvedPath,
} from "../execution/types.js";
import { allowsCorrection, type ICheckRequest, parseCheckRequest } from "./checkRequest.js";
import { SessionRuntime } from "./runtime.js";
import { type ISessionJournal, type ISessionWorkspace, SessionStore } from "./store.js";

const prompt: string = "/verify-change --test picker.test.js --expect \"筛选 Beta\" --file picker.js --fix -- 实施标题筛选";
const config: IOpenAIConfig = {
	apiKey: "fixture", baseURL: "https://fixture.invalid/v1", modelName: "test", reasoningEffort: "medium",
};

/**
 * 根据一次真实编辑前后的文件内容组装模型补丁
 * @param from 原始文本
 * @param to 新文本
 * @param path 待更新目标
 */
function patch(from: string, to: string, path: string = "picker.js"): string {
	return `*** Begin Patch\n*** Update File: ${path}\n@@\n-${from}\n+${to}\n*** End Patch`;
}

/** 用户才可选择受控入口，模型和引用材料不产生额外流程 */
function parseSelections(): void {
	assert.equal(parseCheckRequest("请阅读 " + prompt, "id", false), undefined);
	assert.throws(parseCheckRequest.bind(undefined, prompt, "id", true), /Plan/u);
	for (const args of ["", "--test ../file.test.js", "--file a --lint --lint", "--expect wrong", "--types",
		"--test foo.test.js --bad", "--test foo.test.js;echo", "--cli \"a.js\" --expect", "--file a --fix"]) {
		assert.throws(parseCheckRequest.bind(undefined, `/verify-change ${args} -- 试试`, "id", false));
	}

	const value: ICheckRequest | undefined = parseCheckRequest(prompt.replace("--fix",
		"--lint --types --diff --cli \"build/nano entry.js\" --expect \"Usage\" --fix"), "id", false);
	assert.equal(value?.fix, true);
	assert.equal(value.checks.length, 5);
	assert.deepEqual(value.checks[0]?.assertions, ["筛选 Beta"]);
	assert.deepEqual(value.checks[4]?.assertions, ["Usage"]);
	const allowed: Set<string> = new Set(["picker.js"]);
	assert.equal(allowsCorrection({ patch: patch("old", "new") }, allowed), true);
	assert.equal(allowsCorrection({ patch: patch("old", "new", "other.js") }, allowed), false);
	assert.equal(allowsCorrection({ patch: patch("old", "new"), hostReason: "修改" }, allowed), false);
	const deletion: string = "*** Begin Patch\n*** Delete File: picker.js\n*** End Patch";
	assert.equal(allowsCorrection({ patch: deletion }, allowed), false);
}

/** 阻止夹具意外访问其他文件或真实进程 */
function unexpected(): never {
	return assert.fail("本次只允许受控的测试和补丁");
}

/**
 * 用真实会话日志、SDK、作业调度和临时磁盘驱动一次完整修改
 * @param context 隔离模拟模型与工作区
 * @param mode 首次复验后的模型动作与真实测试结果
 */
async function exerciseFlow(context: TestContext, mode: "fixed" | "persistent" | "outside" | "empty"): Promise<void> {
	const root: string = await realpath(await mkdtemp(join(tmpdir(), "nca-check-")));
	const target: string = join(root, "picker.js");
	const workspace: ISessionWorkspace = { executionRoot: root };
	const store: SessionStore = new SessionStore(join(root, "state"));
	const journal: ISessionJournal = await store.create(workspace);
	await writeFile(target, "old\n");
	await writeFile(join(root, "picker.test.js"), "fixture");
	const bodies: string[] = [];
	const launches: ILaunchRequest[] = [];
	const writes: string[] = [];

	/**
	 * 模拟模型先改写，提交草稿，在新增错误可核实时再给出一份补丁
	 * @param input SDK 请求的网关地址
	 * @param init 模型请求参数与历史
	 */
	async function gateway(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
		const request: Request = new Request(input, init);
		assert.equal(request.url, config.baseURL + "/chat/completions");
		bodies.push(await request.text());
		const first: boolean = bodies.length === 1;
		const edit: boolean = first || bodies.length === 3;
		const change: string = first ? patch("old", "broken") :
				patch("broken", "fixed", mode === "outside" ? "other.js" : "picker.js");
		const delta: object = edit ? { role: "assistant", tool_calls: [{
			index: 0, id: first ? "edit" : "repair", type: "function",
			function: { name: "applyPatch", arguments: JSON.stringify({ patch: change }) },
		}] } : { role: "assistant", content: "已修改筛选逻辑" };
		const chunk: object = { id: "fixture", model: "test", created: 1, choices: [
			{ index: 0, delta, finish_reason: edit ? "tool_calls" : "stop" },
		] };
		return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
			headers: { "Content-Type": "text/event-stream" },
		});
	}

	/** 给每个命令返回工作区真实根 */
	function resolvePath(): Promise<TResolvedPath> {
		return Promise.resolve({ status: "resolved", path: root });
	}

	/**
	 * 用后端实际收据确认每一次生效的文件修改
	 * @param directory 本次写入已确认的工作区
	 * @param text 发给工具的补丁
	 */
	function preparePatch(directory: string, text: string): Promise<TPreparedPatch> {
		assert.equal(directory, root);
		const next: string = writes.length === 0 ? "broken" : "fixed";
		assert.equal(text, patch(writes.length === 0 ? "old" : "broken", next));
		/** 从当前磁盘捕获本次修改的真实前后内容 */
		async function apply(): Promise<TApplyPatchResult> {
			const before: Buffer = await readFile(target);
			const after: Buffer = Buffer.from(next + "\n");
			await writeFile(target, after);
			writes.push(next);
			return { status: "applied", applied: [target], conflicts: [],
				evidence: [createPatchEvidence(target, target, before, after)] };
		}

		return Promise.resolve({ status: "prepared", paths: [target], apply });
	}

	/**
	 * 根据实际磁盘内容上报检查，第二次作业先交回 running 再结算
	 * @param request 执行会话分派的真实命令
	 * @param output 作业输出接收器
	 */
	async function start(
		request: ILaunchRequest, output: (channel: TOutputChannel, bytes: Uint8Array) => void,
	): Promise<TBackendStart> {
		launches.push(request);
		assert.equal(request.action.kind, "command");
		assert.match(request.action.command, /--test-reporter=.*picker\.test\.js/u);
		assert.equal(request.scope, "workspace");
		const content: string = await readFile(target, "utf8");
		const failed: boolean = content === "broken\n" || (content === "fixed\n" && mode === "persistent");
		const row: string = JSON.stringify({ file: "picker.test.js", line: 1, column: 1, name: "筛选 Beta",
			state: failed ? "failed" : "passed", ...(failed ? { message: "标题不匹配" } : {}) });
		const report: string = mode === "empty" ? "{\"collected\":0}" : row + "\n{\"collected\":1}";
		output("stdout", Buffer.from(report + "\n"));
		const exit: TBackendExit = { status: "exited", exitCode: failed && mode !== "empty" ? 1 : 0 };
		return { status: "started", process: {
			exited: delay(launches.length === 2 ? 300 : 1, exit), closeStdin: unexpected, writeStdin: unexpected,
			stop: unexpected,
		} };
	}

	const backend: IExecutionBackend = { resolvePath, commands: { start },
		files: { preparePatch, listFiles: unexpected, readFile: unexpected, searchFiles: unexpected } };
	context.mock.method(globalThis, "fetch", gateway);
	let runtime: SessionRuntime = new SessionRuntime({ workspaceRoot: root, backend, journal, config });
	try {
		await runtime.startTurn(prompt);
		assert.equal(runtime.readOnly, false, runtime.notice);
		const last: string = JSON.stringify(journal.events.at(-1)?.data).slice(0, 720);
		assert.equal(runtime.review.current?.status, "completed", last);
		assert.equal(bodies.length, mode === "empty" ? 2 : 3, last);
		const corrected: boolean = mode === "fixed" || mode === "persistent";
		assert.deepEqual(writes, corrected ? ["broken", "fixed"] : ["broken"]);
		assert.equal(launches.length, corrected ? 3 : 2);
		const expected: RegExp = mode === "fixed" ? /test · 通过/u : mode === "empty" ? /未验证/u : /test · 失败/u;
		assert.match(last, expected);
		assert.match(runtime.review.checks?.join("\n") ?? "", expected);
		const receipt: NonNullable<typeof runtime.review.checkSummaries>[number] | undefined =
			runtime.review.checkSummaries?.[0];
		assert.equal(receipt?.turnId, runtime.review.current.id);
		assert.equal(receipt.state, mode === "fixed" ? "passed" : mode === "empty" ? "unverified" : "failed");
		assert.deepEqual(receipt.tests, mode === "empty" ? undefined : { passed: mode === "fixed" ? 1 : 0, total: 1 });
		if (mode === "empty") {
			assert.doesNotMatch(runtime.review.checks?.join("\n") ?? "", /用例 0\/0 通过/u);
		}

		if (mode !== "empty") {
			assert.match(bodies[2] ?? "", /新增.*标题不匹配/u);
		}

		if (mode !== "fixed") {
			return;
		}

		const verify: NonNullable<typeof runtime.review.current>["verifications"][number] | undefined =
			runtime.review.current.verifications.at(-1);
		assert.ok(verify?.canRerun === true);
		await runtime.close();
		const reopened: ISessionJournal = await store.open(workspace, journal.id);
		runtime = new SessionRuntime({ workspaceRoot: root, backend, journal: reopened, config });
		await runtime.refreshChecks();
		assert.match(runtime.review.checks?.join("\n") ?? "", /test · 通过/u);
		assert.deepEqual(runtime.review.checkSummaries?.[0], receipt);
		assert.equal(launches.length, 3);
		await writeFile(target, "external\n");
		await runtime.refreshChecks();
		assert.match(runtime.review.checks?.join("\n") ?? "", /已过期/u);
		assert.equal(runtime.review.checkSummaries[0].state, "stale");
		assert.equal(runtime.review.checkSummaries[0].tests, undefined);
		await runtime.close();
		await writeFile(target, "fixed\n");
		const reverted: ISessionJournal = await store.open(workspace, journal.id);
		runtime = new SessionRuntime({ workspaceRoot: root, backend, journal: reverted, config });
		await runtime.refreshChecks();
		assert.match(runtime.review.checks?.join("\n") ?? "", /已过期/u);
		await runtime.rerunVerification(verify);
		assert.equal(launches.length, 4);
		assert.equal(bodies.length, 3);
		assert.match(runtime.review.checks?.join("\n") ?? "", /test · 通过/u);
		assert.equal(runtime.review.current?.verifications.length, 4);
		assert.equal(await readFile(target, "utf8"), "fixed\n");
	} finally {
		await runtime.close();
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	}
}

void test("verify-change 只接受用户在限定路径和断言内选定的检查", parseSelections);
for (const mode of ["fixed", "persistent", "outside", "empty"] as const) {
	/**
	 * 对每种结算或越界情况使用独立的会话和磁盘
	 * @param context 安装模拟网关的测试生命周期
	 */
	async function checkFlow(context: TestContext): Promise<void> {
		await exerciseFlow(context, mode);
	}

	void test(`verify-change ${mode} 复核版本与实际用例，最多一次修正并保留重跑证据`, checkFlow);
}
