import assert from "node:assert/strict";
import { test } from "node:test";

import { commitPatch, type IPatchTarget, type PatchReceipt, patchResultSchema } from "./patchResult.js";
import { PatchChannel } from "./patchWorker.js";
import type { IRunningProcess, TApplyPatchResult } from "./types.js";

/** 取消时提交过的文件仍有差异，正在写入的文件只能待核实，剩余文件不能被派发 */
async function cancelDuringCommit(): Promise<void> {
	const cancellation: AbortController = new AbortController();
	const started: string[] = [];
	const targets: IPatchTarget[] = [{ path: "first" }, { path: "partial" }, { path: "not-started" }];
	/**
	 * 第二个目标只创建了文件，尚未确认全部内容
	 * @param target 模拟单次文件提交
	 * @param signal 本次补丁的取消信号
	 * @param receipt 实际变更账本
	 */
	function commit(target: IPatchTarget, signal: AbortSignal, receipt: PatchReceipt): Promise<void> {
		started.push(target.path);
		if (target.path === "partial") {
			receipt.pending(target.path);
			cancellation.abort();
			signal.throwIfAborted();
		}

		receipt.confirm(undefined, target.path, undefined, Buffer.from("已落盘"));
		return Promise.resolve();
	}

	const result: TApplyPatchResult = await commitPatch(targets, cancellation.signal, commit);
	assert.deepEqual(started, ["first", "partial"]);
	assert.partialDeepStrictEqual(result, {
		status: "conflict", applied: ["first"], unapplied: ["not-started"], uncertain: ["partial"],
		conflicts: [{ phase: "commit", reason: "cancelled", path: "partial" }],
		evidence: [{ kind: "add", afterPath: "first" }],
	});
	assert.deepEqual(patchResultSchema.parse(result), result);
	assert.equal(patchResultSchema.safeParse({ ...result, applied: ["partial"] }).success, false);
	assert.equal(patchResultSchema.safeParse({ ...result, status: "applied" }).success, false);
	assert.equal(patchResultSchema.safeParse({ ...result, uncertain: ["first"] }).success, false);
	assert.equal((await commitPatch(targets, cancellation.signal, commit)).status, "cancelled");
	assert.deepEqual(started, ["first", "partial"]);
}

/** 进程看似成功退出但没有可信回执时，不能把目标推断成已执行或零写入 */
async function missingPatchReceipt(): Promise<void> {
	const targets: IPatchTarget[] = [{ path: "before", target: "after" }, { path: "another" }];
	for (const output of [
		"", "{", JSON.stringify({ status: "applied" }), "x".repeat(1024 * 1024 + 1),
		JSON.stringify({ status: "applied", applied: ["another"], conflicts: [] }),
		JSON.stringify({ status: "applied", applied: ["before", "after", "wrong"], conflicts: [] }),
	]) {
		const channel: PatchChannel = new PatchChannel();

		/**
		 * 接收计划后只交回部分输出或损坏的收据
		 * @param plan 已冻结的补丁请求
		 */
		function writeStdin(plan: string): Promise<void> {
			assert.deepEqual(JSON.parse(plan), { changes: targets });
			channel.receive("stdout", Buffer.from(output));
			return Promise.resolve();
		}

		/** 本用例进程自行结束，父进程无需额外清理 */
		function unexpected(): never {
			assert.fail("意外的进程操作");
		}

		const worker: IRunningProcess = {
			writeStdin, closeStdin: unexpected, stop: unexpected, exited: Promise.resolve({ status: "exited", exitCode: 0 }),
		};
		const result: TApplyPatchResult = await channel.submit(worker, { changes: targets }, new AbortController().signal);
		assert.partialDeepStrictEqual(result, {
			status: "conflict", applied: [], unapplied: [], uncertain: ["before", "after", "another"], evidence: [],
			conflicts: [{ reason: "unconfirmed", path: "before" }, { reason: "unconfirmed", path: "another" }],
		});
		assert.deepEqual(patchResultSchema.parse(result), result);
	}
}

void test("commitPatch 部分写入后取消只确认已写入的路径，后续目标零派发", cancelDuringCommit);
void test("PatchChannel 在 worker 无回执或 JSON 损坏时将所有目标标为待核实", missingPatchReceipt);
