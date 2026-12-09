import type { TApplyPatchResult } from "../types.js";
import { executePreparedPatch, type IWindowsPatch, windowsPatchSchema } from "./patch.js";

/** 从专用管道读取预检计划，以当前受限进程的权限写文件 */
async function main(): Promise<void> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin as AsyncIterable<Uint8Array>) {
		chunks.push(Buffer.from(chunk));
	}

	let result: TApplyPatchResult;
	try {
		const payload: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		const plan: IWindowsPatch = windowsPatchSchema.parse(payload);
		result = await executePreparedPatch(plan, new AbortController().signal, true);
	} catch (error) {
		result = { status: "invalid_input", message: error instanceof Error ? error.message : "补丁计划无效。" };
	}

	process.stdout.write(JSON.stringify(result));
}

await main();
