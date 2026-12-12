import { applyPatchVersions } from "../execution/patchResult.js";
import type { IReadFileVersion } from "../execution/types.js";
import type { ISessionEvent } from "./events.js";

interface IReadVersionFields {
	/** 仅完整原始文件摘要可以登记到日志 */
	readonly readVersion?: IReadFileVersion;
}

/**
 * 从真实工具结果读取绝对路径和摘要，不解析可能已截断的展示文本
 * @param output 由模型工具派发器交回的 readFile 结果
 */
export function readVersionFields(output: unknown): IReadVersionFields {
	if (output instanceof Object && "status" in output && output.status === "ok" &&
		"path" in output && typeof output.path === "string" && "version" in output && typeof output.version === "string" &&
		/^[a-f0-9]{64}$/u.test(output.version)) {
		return { readVersion: { path: output.path, digest: output.version } };
	}

	return {};
}

/**
 * 按确定的日志顺序重建最近一次实际读取或写入的内容版本
 * @param events 通过当前日志格式和顺序验证的事件
 */
export function recoverReadVersions(events: readonly ISessionEvent[]): ReadonlyMap<string, string> {
	const versions: Map<string, string> = new Map();
	for (const { data } of events) {
		if (data.type === "turn.started") {
			for (const { readVersion } of data.references ?? []) {
				if (readVersion !== undefined) {
					versions.set(readVersion.path, readVersion.digest);
				}
			}
		} else if (data.type === "tool.finished" && data.readVersion !== undefined) {
			versions.set(data.readVersion.path, data.readVersion.digest);
		} else if (data.type === "operation.finished" &&
			(data.result.status === "applied" || data.result.status === "conflict")) {
			applyPatchVersions(versions, data.result);
		}
	}

	return versions;
}
