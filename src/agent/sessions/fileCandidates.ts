import { execFile, type ExecFileOptionsWithBufferEncoding } from "node:child_process";
import { setImmediate } from "node:timers/promises";
import { promisify } from "node:util";

import { findWorkspaceGit, gitWorkspaceEnvironment } from "./workspace.js";

const execGit: typeof execFile.__promisify__ = promisify(execFile);

/**
 * 判断路径分量能否作为普通文件引用的一部分
 * @param part 用户引用或已枚举路径中的一个分量
 */
export function validPart(part: string): boolean {
	return part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git" && !part.includes("\0") &&
		(process.platform !== "win32" || !/[:\\]/u.test(part));
}

/**
 * 从 Git 根取得已跟踪或未忽略路径，按 NUL 分割以保留文件名原样
 * @param root 已解析的 Git 工作树根或指定子目录
 * @param signal 关闭选择器或中断搜索时取消列表查询
 * @param executable 本次查询已定位的工作区外 Git 路径
 */
export async function gitReferencePaths(
	root: string, signal: AbortSignal, executable?: string,
): Promise<readonly string[]> {
	const git: string | undefined = executable ?? await findWorkspaceGit(root);
	signal.throwIfAborted();
	if (git === undefined) {
		throw new Error("PATH 上找不到工作区以外的 Git。");
	}

	const options: ExecFileOptionsWithBufferEncoding = {
		cwd: root, env: gitWorkspaceEnvironment(), signal, windowsHide: true, timeout: 10_000,
		maxBuffer: 16 * 1024 * 1024, encoding: "buffer",
	};
	const stdout: Buffer = (await execGit(git, [
		"--no-optional-locks", "-c", "core.fsmonitor=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard",
	], options)).stdout;
	const paths: Set<string> = new Set();
	let decoded: number = 0;
	const decoder: TextDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	for (let start: number = 0; start < stdout.length;) {
		// 大型检出按批交还事件循环，确保关闭选择器或取消工具及时生效
		if (++decoded % 1_024 === 0) {
			await setImmediate();
		}

		signal.throwIfAborted();
		const end: number = stdout.indexOf(0, start);
		if (end < 0) {
			throw new Error("Git 文件列表没有完整结束。");
		}

		try {
			const path: string = decoder.decode(stdout.subarray(start, end));
			if (path.split("/").every(validPart)) {
				paths.add(path);
			}
		} catch {
			// 非 UTF-8 文件名无法用草稿字符串无歧义地引用
		}

		start = end + 1;
	}

	return [...paths].sort();
}
