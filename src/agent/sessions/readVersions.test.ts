import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { IOpenAIConfig } from "../../types.js";
import { createLinuxExecutionBackend } from "../execution/linux/backend.js";
import { executeLinuxPatch, prepareLinuxPatch } from "../execution/linux/patch.js";
import { patchDigest } from "../execution/patchEvidence.js";
import type { IExecutionBackend, TPreparedPatch } from "../execution/types.js";
import { createWindowsExecutionBackend } from "../execution/windows/backend.js";
import { readFilePreview } from "./filePreview.js";
import { type IFileReferenceInput, prepareFileReferences, previewFileReference } from "./fileReferences.js";
import { SessionRuntime } from "./runtime.js";
import { type ISessionJournal, type ISessionWorkspace, SessionStore } from "./store.js";

/** Linux 测试只覆盖有真实路径校验的预检，不依赖宿主已启用完整沙箱 */
function fileBackend(): IExecutionBackend {
	if (process.platform === "win32") {
		return createWindowsExecutionBackend();
	}

	const backend: IExecutionBackend = createLinuxExecutionBackend();
	/**
	 * 用已经授权的临时目录核对文件，版本冲突时不会执行计划
	 * @param root 临时工作区
	 * @param patch 本次测试补丁
	 * @param signal 本轮的生存期
	 * @param versions 通过真实读取或日志恢复的全文件版本
	 */
	function preparePatch(
		root: string, patch: string, signal: AbortSignal, versions?: ReadonlyMap<string, string>,
	): Promise<TPreparedPatch> {
		return prepareLinuxPatch(root, patch, signal, executeLinuxPatch, versions);
	}

	return { ...backend, files: { ...backend.files, preparePatch } };
}

/**
 * 第一次会话显式引用一个文件并通过工具读另一个，冷恢复后两者都应拒绝过期写入
 * @param context 隔离模拟网关并回收临时工作区
 */
async function restoreReadSnapshots(context: TestContext): Promise<void> {
	const root: string = await realpath(await mkdtemp(join(tmpdir(), "nano-version-test-")));
	/** 只回收独立测试目录 */
	async function cleanup(): Promise<void> {
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	}

	context.after(cleanup);
	const workspace: ISessionWorkspace = { executionRoot: root };
	const store: SessionStore = new SessionStore(join(root, "state"));
	const config: IOpenAIConfig = {
		apiKey: "fixture", baseURL: "https://fixture.invalid/v1", modelName: "fixture", reasoningEffort: "medium",
	};
	const names: string[] = ["reference.txt", "source.txt"];
	const original: string = "head\r\ninitial";
	const external: string = "head\r\nexternal";
	for (const name of names) {
		await writeFile(join(root, name), original);
	}

	let requests: number = 0;
	const patch: string = [
		"*** Begin Patch", "*** Update File: reference.txt", "@@", "-head", "+edited",
		"*** Update File: source.txt", "@@", "-head", "+edited", "*** End Patch",
	].join("\n");
	/** 第一轮只读，第二轮请求执行上下文仍匹配的补丁 */
	function gateway(): Promise<Response> {
		requests++;
		const read: boolean = requests === 1;
		const tool: boolean = read || requests === 3;
		const delta: object = tool ? { role: "assistant", tool_calls: [{
			index: 0, id: read ? "read" : "edit", type: "function",
			function: { name: read ? "readFile" : "applyPatch",
				arguments: JSON.stringify(read ? { path: "source.txt", maxLines: 1 } : { patch }) },
		}] } : { role: "assistant", content: "已核对" };
		const chunk: object = { id: "test", model: config.modelName, created: 1,
			choices: [{ index: 0, delta, finish_reason: tool ? "tool_calls" : "stop" }] };
		return Promise.resolve(new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n", {
			headers: { "Content-Type": "text/event-stream" },
		}));
	}

	context.mock.method(globalThis, "fetch", gateway);
	const writer: ISessionJournal = await store.create(workspace);
	const runtime: SessionRuntime = new SessionRuntime({ workspaceRoot: root, backend: fileBackend(), config,
		journal: writer });
	const prompt: string = "读取 \"source.txt\" 并参考 @\"reference.txt\":L1-L1";
	try {
		const input: IFileReferenceInput | undefined = await prepareFileReferences(prompt, workspace, runtime.execution);
		assert.ok(input);
		assert.equal(input.references[0]?.readVersion?.digest, patchDigest(Buffer.from(original)));
		assert.doesNotMatch(input.input, /readVersion/u);
		await runtime.startTurn(prompt, await runtime.prepareReferencedTurn(input));
		assert.equal(runtime.readOnly, false);
		assert.equal(requests, 2);
	} finally {
		await runtime.close();
	}

	for (const name of names) {
		await writeFile(join(root, name), external);
	}

	const reopened: ISessionJournal = await store.open(workspace, writer.id);
	const resumed: SessionRuntime = new SessionRuntime({ workspaceRoot: root, backend: fileBackend(), config,
		journal: reopened });
	try {
		const before: number = reopened.events.length;
		await readFilePreview("source.txt", workspace, resumed.execution, new AbortController().signal);
		await previewFileReference("source.txt", workspace, resumed.execution, new AbortController().signal);
		// 预览和未正式发送的引用不改变上次交付给模型的文件版本
		await prepareFileReferences(prompt, workspace, resumed.execution);
		assert.equal(requests, 2);
		assert.equal(reopened.events.length, before);
		await resumed.startTurn("将第一行改为 edited");
		assert.equal(resumed.readOnly, false);
		assert.equal(requests, 4);
		let receipts: number = 0;
		for (const { data } of reopened.events) {
			if (data.type === "operation.finished") {
				receipts++;
				assert.partialDeepStrictEqual(data.result, {
					status: "conflict", applied: [], unapplied: names, conflicts: [
						{ reason: "read_changed", path: "reference.txt" }, { reason: "read_changed", path: "source.txt" },
					],
				});
			}
		}

		assert.equal(receipts, 1);
		for (const name of names) {
			assert.equal(await readFile(join(root, name), "utf8"), external);
		}
	} finally {
		await resumed.close();
	}
}

void test("SessionRuntime 冷恢复后 readFile 和已接纳引用的旧版本都阻止过期写入", restoreReadSnapshots);
