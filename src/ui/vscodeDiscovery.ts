import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join, relative, sep } from "node:path";

/**
 * 判断环境变量名是否指向可执行文件搜索路径
 * @param key 环境继承时保留原始大小写的变量名
 */
function isPathKey(key: string): boolean {
	return key.toUpperCase() === "PATH";
}

/**
 * 获取 PATH 上 VS Code 的直接启动入口
 * @param env 当前进程的系统环境
 * @param excludedRoot 打开私有配置时必须跳过的真实工作树根
 */
export async function findVSCode(env: NodeJS.ProcessEnv, excludedRoot?: string): Promise<string | undefined> {
	const pathKey: string | undefined = Object.keys(env).find(isPathKey);
	const path: string = pathKey === undefined ? "" : env[pathKey] ?? "";
	for (const entry of path.split(delimiter)) {
		const directory: string = entry.replace(/^"|"$/gu, "");
		if (!isAbsolute(directory)) {
			continue;
		}

		const candidates: string[] = [join(directory, process.platform === "win32" ? "Code.exe" : "code")];
		if (process.platform === "win32") {
			try {
				if ((await stat(join(directory, "code.cmd"))).isFile()) {
					candidates.push(join(directory, "..", "Code.exe"));
				}
			} catch {
				// 只有标准的 code.cmd 安装入口可以用于查找上级目录的 Code.exe
			}
		}

		for (const candidate of candidates) {
			try {
				const resolved: string = await realpath(candidate);
				if (excludedRoot !== undefined) {
					const fromRoot: string = relative(excludedRoot, resolved);
					if (!isAbsolute(fromRoot) && fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`)) {
						continue;
					}
				}

				if ((await stat(resolved)).isFile()) {
					await access(resolved, constants.X_OK);
					return excludedRoot === undefined ? candidate : resolved;
				}
			} catch {
				// 此处没有直接可启动的 VS Code，继续检查 PATH 上的安装
			}
		}
	}

	return undefined;
}
