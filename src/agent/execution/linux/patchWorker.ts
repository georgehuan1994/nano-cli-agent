import { createInterface, type Interface } from "node:readline";

import type { TApplyPatchResult, TWriteScope } from "../types.js";
import { executeLinuxPatch, type ILinuxPatch, linuxPatchSchema } from "./patch.js";

/** 从专用 stdin 读取计划和取消信号，报告隔离内已经生效的改动 */
async function main(): Promise<void> {
	const scope: TWriteScope = process.argv[2] === "host" ? "host" : "workspace";
	const reader: Interface = createInterface({ input: process.stdin, crlfDelay: Infinity });
	const lines: AsyncIterator<string, unknown> = reader[Symbol.asyncIterator]();
	const controller: AbortController = new AbortController();

	/** 取消后续修改与等待中的写入 */
	function cancel(): void {
		controller.abort();
	}

	let result: TApplyPatchResult;
	try {
		const { value }: IteratorResult<string, unknown> = await lines.next();
		const raw: unknown = JSON.parse(String(value));
		const plan: ILinuxPatch = linuxPatchSchema.parse(raw);
		void lines.next().then(cancel, cancel);
		result = await executeLinuxPatch(plan, scope, controller.signal);
	} catch (error) {
		result = { status: "invalid_input", message: error instanceof Error ? error.message : "补丁计划无效。" };
	} finally {
		reader.close();
		process.stdin.destroy();
	}

	process.stdout.write(JSON.stringify(result));
}

await main();
