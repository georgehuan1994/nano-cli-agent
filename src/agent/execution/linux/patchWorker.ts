import { runPatchWorker } from "../patchWorker.js";
import type { TApplyPatchResult, TWriteScope } from "../types.js";
import { executeLinuxPatch, type ILinuxPatch, linuxPatchSchema } from "./patch.js";

/**
 * 以监督器获准的 Linux 写入范围提交
 * @param plan 已通过校验的写入计划
 * @param signal 通知 worker 停止后续写入
 */
function execute(plan: ILinuxPatch, signal: AbortSignal): Promise<TApplyPatchResult> {
	const scope: TWriteScope = process.argv[2] === "host" ? "host" : "workspace";
	return executeLinuxPatch(plan, scope, signal);
}

await runPatchWorker(linuxPatchSchema, execute);
