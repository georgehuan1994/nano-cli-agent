import { runPatchWorker } from "../patchWorker.js";
import type { TApplyPatchResult } from "../types.js";
import { executePreparedPatch, type IWindowsPatch, windowsPatchSchema } from "./patch.js";

/**
 * Windows worker 只执行当前工作区内已批准的操作
 * @param plan 受限写入计划
 * @param signal 从管道接收的取消信号
 */
function execute(plan: IWindowsPatch, signal: AbortSignal): Promise<TApplyPatchResult> {
	return executePreparedPatch(plan, signal, true);
}

await runPatchWorker(windowsPatchSchema, execute);
