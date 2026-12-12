import { createInterface, type Interface } from "node:readline";
import { stripVTControlCharacters } from "node:util";

import { z } from "zod";

import { type IPatchTarget, patchResultSchema, uncertainPatch } from "./patchResult.js";
import type { IRunningProcess, TApplyPatchResult, TBackendExit, TOutputChannel } from "./types.js";

interface IPatchPlan {
	/** 只能提交预检时冻结的这一组变更 */
	readonly changes: readonly IPatchTarget[];
}

const maxResponse: number = 1024 * 1024;
const replySchema: z.ZodType<TApplyPatchResult> = z.union([
	patchResultSchema,
	z.strictObject({ status: z.enum(["invalid_input", "cancelled", "denied"]), message: z.string() }),
]);

/**
 * 回执必须逐个涵盖已派发的目标，不能凭一份合法但缺项的结果认定全批完成
 * @param plan 通过预检并交付的实际计划
 * @param result 已核对数据结构和路径互斥性的进程结果
 */
function coversPlan(plan: IPatchPlan, result: TApplyPatchResult): boolean {
	if (result.status !== "applied" && result.status !== "conflict") {
		return true;
	}

	const pending: Set<string> = new Set();
	for (const change of plan.changes) {
		pending.add(change.path);
		if (change.target !== undefined) {
			pending.add(change.target);
		}
	}

	for (const path of [...result.applied, ...result.unapplied ?? [], ...result.uncertain ?? []]) {
		if (!pending.delete(path)) {
			return false;
		}
	}

	return pending.size === 0;
}

/**
 * 受限进程读取首条计划，第二条消息或断开连接会取消后续写入
 * @param schema 当前平台的冻结计划格式
 * @param execute 只在完成输入校验后才启动的提交逻辑
 */
export async function runPatchWorker<TPlan extends IPatchPlan>(
	schema: z.ZodType<TPlan>, execute: (plan: TPlan, signal: AbortSignal) => Promise<TApplyPatchResult>,
): Promise<void> {
	const reader: Interface = createInterface({ input: process.stdin, crlfDelay: Infinity });
	const lines: AsyncIterator<string, unknown> = reader[Symbol.asyncIterator]();
	const controller: AbortController = new AbortController();

	/** 停止后续提交，保留已经完成的部分 */
	function cancel(): void {
		controller.abort();
	}

	let plan: TPlan | undefined;
	let result: TApplyPatchResult;
	try {
		const { value }: IteratorResult<string, unknown> = await lines.next();
		const raw: unknown = JSON.parse(String(value));
		plan = schema.parse(raw);
		void lines.next().then(cancel, cancel);
		result = await execute(plan, controller.signal);
	} catch (error) {
		const message: string = error instanceof Error ? error.message : "补丁 worker 异常。";
		result = plan === undefined ? { status: "invalid_input", message } : uncertainPatch(plan.changes, message);
	} finally {
		reader.close();
		process.stdin.destroy();
	}

	process.stdout.write(JSON.stringify(result));
}

/** 只从受限写入进程的专用管道接收一份有界回执 */
export class PatchChannel {
	readonly #output: Buffer[] = [];
	readonly #diagnostics: Buffer[] = [];
	#length: number = 0;
	#diagnosticBytes: number = 0;

	/**
	 * 保留完整标准输出及少量标准错误，超过上限不能解析前缀作为收据
	 * @param channel 后端确认的流
	 * @param bytes 当前数据块
	 */
	public receive(channel: TOutputChannel, bytes: Uint8Array): void {
		if (channel === "stdout") {
			this.#length += bytes.byteLength;
			if (this.#length <= maxResponse) {
				this.#output.push(Buffer.from(bytes));
			}
		} else if (channel === "stderr" && this.#diagnosticBytes < 4096) {
			const part: Buffer = Buffer.from(bytes.subarray(0, 4096 - this.#diagnosticBytes));
			this.#diagnostics.push(part);
			this.#diagnosticBytes += part.byteLength;
		}
	}

	/**
	 * 发送不可变计划并等待实际结算，写入开始后丢失回执只能报告待核实
	 * @param worker 受限进程句柄
	 * @param plan 所有获批的变更
	 * @param signal 操作或宿主授权的取消信号
	 */
	public async submit(worker: IRunningProcess, plan: IPatchPlan, signal: AbortSignal): Promise<TApplyPatchResult> {
		const protocol: AbortSignal = new AbortController().signal;
		let finished: boolean = false;
		let cancellation: Promise<void> | undefined;

		/** 无法交付取消时由监督器终止作业 */
		function stopWorker(): Promise<void> {
			return worker.stop();
		}

		/** 先请求 worker 停止后续变更并等待已写入部分的收据 */
		function cancel(): void {
			cancellation ??= worker.writeStdin("cancel\n", protocol).catch(stopWorker);
		}

		try {
			if (signal.aborted) {
				return { status: "cancelled", message: "未派发补丁，操作已取消。" };
			}

			const sent: Promise<void> = worker.writeStdin(JSON.stringify(plan) + "\n", protocol);
			signal.addEventListener("abort", cancel, { once: true });
			await sent;
			const exit: TBackendExit = await worker.exited;
			finished = true;
			if (exit.status !== "exited") {
				return uncertainPatch(plan.changes, exit.message);
			}

			if (exit.exitCode !== 0 || this.#length === 0 || this.#length > maxResponse) {
				const detail: string = stripVTControlCharacters(Buffer.concat(this.#diagnostics).toString("utf8")).trim();
				return uncertainPatch(plan.changes, ("受限补丁 worker 未返回完整结果。 " + detail).trim());
			}

			const raw: unknown = JSON.parse(Buffer.concat(this.#output).toString("utf8"));
			const result: z.ZodSafeParseResult<TApplyPatchResult> = replySchema.safeParse(raw);
			return result.success && coversPlan(plan, result.data)
				? result.data : uncertainPatch(plan.changes, "无法验证补丁回执。");
		} catch {
			return uncertainPatch(plan.changes, "补丁传输中断或回执损坏。");
		} finally {
			signal.removeEventListener("abort", cancel);
			if (!finished) {
				await worker.stop();
			}

			await cancellation;
		}
	}
}
