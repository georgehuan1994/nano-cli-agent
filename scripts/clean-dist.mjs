import { lstatSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** 清除旧编译文件，确保打包只包含当前源码的产物 */
function cleanDistribution() {
	const repo = realpathSync.native(fileURLToPath(new URL("../", import.meta.url)));
	const output = join(repo, "dist");
	const entry = lstatSync(output, { throwIfNoEntry: false });
	if (entry === undefined) {
		return;
	}

	// 链接或重解析到其他实际路径的目录不能作为清理目标
	if (!entry.isDirectory() || realpathSync.native(output) !== output) {
		throw new Error(`无法清理构建目录 ${output}`);
	}

	rmSync(output, { recursive: true });
}

cleanDistribution();
