import { execFile } from "node:child_process";
import { createHash, type Hash } from "node:crypto";
import { type FileHandle, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { openLinuxPath, openLinuxRead, verifyLinuxPath } from "../execution/linux/paths.js";
import type * as windowsPaths from "../execution/windows/paths.js";
import type { IWindowsFileHandle } from "../execution/windows/paths.js";
import { type TVerificationCheck, type TVerificationVersion, verificationCheckSchema } from "./verificationTypes.js";
import {
	findWorkspaceGit, gitWorkspaceEnvironment, type ISessionWorkspace, readSessionWorkspace,
} from "./workspace.js";

const gitQuery: typeof execFile.__promisify__ = promisify(execFile);
const source: boolean = import.meta.url.endsWith(".ts");
const testReporter: string = new URL(
	source ? "./verificationReporter.ts" : "./verificationReporter.js", import.meta.url).href;
const nativeLoader: string = new URL(
	source ? "./verificationLoader.ts" : "./verificationLoader.js", import.meta.url).href;
const windows: boolean = process.platform === "win32";
const lintFormatter: string = fileURLToPath(new URL(source ? "./verificationLint.ts" : "./verificationLint.js",
	import.meta.url));
const gitFlags: string = "--no-pager --no-optional-locks --literal-pathspecs -c core.fsmonitor=false";
const maxBytes: number = 16 * 1024 * 1024;

/**
 * 将绝对工具路径或工作区参数交给当前平台的固定 Shell
 * @param value 由程序选择的报告器路径或已校验的文件名
 */
function quote(value: string): string {
	const escaped: string = process.platform === "win32" ? value.replace(/['‘’‚‛]/gu, "$&$&") :
			value.replaceAll("'", "'\\''");
	return "'" + escaped + "'";
}

/**
 * 将工作区文件按单个操作数传入，连字符开头的路径也不会被当作选项
 * @param file 已经通过相对路径校验的参数
 */
function operand(file: string): string {
	return quote("./" + file.replaceAll("\\", "/"));
}

/**
 * 只能根据检查种类生成入口，描述和断言不拼入命令
 * @param input 由用户选择并确认的检查范围
 */
export function verificationCommand(input: TVerificationCheck): string {
	const check: TVerificationCheck = verificationCheckSchema.parse(input);
	if (check.kind === "test") {
		const entry: string = check.entry ?? "";
		const loader: string = entry.endsWith("ts") ? " --import " + (windows ? quote(nativeLoader) : "tsx") : "";
		const ffi: string = process.allowedNodeEnvironmentFlags.has("--experimental-ffi") ? " --experimental-ffi" : "";
		// Windows 工作区中嵌套启动测试进程可能被拒绝，单一入口直接在受限 Node 内运行
		const isolation: string = windows ? " --test-isolation=none" : "";
		return "node" + ffi + " --experimental-test-module-mocks" + loader +
			" --test" + isolation + " " + quote("--test-reporter=" + testReporter) + " " + operand(entry);
	}

	if (check.kind === "cli") {
		return "node " + operand(check.entry ?? "") + " --help";
	}

	if (check.kind === "eslint") {
		return "node ./node_modules/eslint/bin/eslint.js --max-warnings 0 --format " + quote(lintFormatter) +
			" -- " + check.files.map(operand).join(" ");
	}

	if (check.kind === "typescript") {
		return "node ./node_modules/typescript/bin/tsc --noEmit --pretty false --project ./tsconfig.json";
	}

	return "git " + gitFlags + " diff --check --no-ext-diff --no-textconv -- " + check.files.map(operand).join(" ");
}

/**
 * 经核验的普通文件必须完整纳入摘要，单次检查共用字节上限
 * @param path 位于真实执行根内的绝对路径
 * @param budget 待校验的剩余字节
 * @param signal 取消检查时停止续读
 */
async function contentDigest(path: string, budget: number, signal?: AbortSignal): Promise<[string, number]> {
	const hash: Hash = createHash("sha256");
	const bytes: Buffer = Buffer.allocUnsafe(64 * 1024);
	let total: number = 0;

	/**
	 * 按实际读到的字节数追加，保留行尾和 BOM 的差异
	 * @param size 当前缓冲区的有效字节数
	 */
	function append(size: number): boolean {
		signal?.throwIfAborted();
		total += size;
		if (total > budget) {
			throw new Error("核对版本的总大小超过 16 MiB");
		}

		hash.update(bytes.subarray(0, size));
		return size > 0;
	}

	if (process.platform === "win32") {
		const paths: typeof windowsPaths = await import("../execution/windows/paths.js");
		/**
		 * 使用内核确认的句柄，拒绝中间目录联接和重解析点
		 * @param actual 实际打开的绝对路径
		 * @param handle 持有的普通文件句柄
		 */
		function capture(actual: string, handle: IWindowsFileHandle): void {
			if (relative(path, actual) !== "") {
				throw new Error("实际检查路径不一致");
			}

			while (append(handle.read(bytes))) {
				// 继续从同一句柄读到文件末尾
			}
		}

		await paths.withVerifiedWindowsPath(path, "file", capture);
	} else {
		const descriptor: FileHandle = await openLinuxPath(path, "file");
		try {
			const file: FileHandle = await openLinuxRead(descriptor);
			try {
				while (append((await file.read(bytes)).bytesRead)) {
					// 读取期间始终持有原文件
				}

				await verifyLinuxPath(descriptor, path);
			} finally {
				await file.close();
			}
		} finally {
			await descriptor.close();
		}
	}

	return [hash.digest("hex"), total];
}

/**
 * 将特定检查依赖的本地程序纳入配置摘要
 * @param check 工作区检查类型与入口
 */
function dependencies(check: TVerificationCheck): string[] {
	if (check.kind === "eslint") {
		return ["eslint/package.json", "eslint/bin/eslint.js"];
	}

	if (check.kind === "typescript") {
		return ["typescript/package.json", "typescript/bin/tsc"];
	}

	return !windows && check.kind === "test" && check.entry?.endsWith("ts") === true ?
			["tsx/package.json", "tsx/dist/loader.mjs"] : [];
}

/**
 * 仅查询所选路径在暂存区中的实际对象，避免暂存内容变化后沿用原差异结果
 * @param root 已确认的真实执行根
 * @param files 所选未暂存差异的目标文件
 * @param signal 当前检查的取消信号
 */
async function indexDigest(root: string, files: readonly string[], signal?: AbortSignal): Promise<string> {
	const git: string | undefined = await findWorkspaceGit(root);
	if (git === undefined) {
		throw new Error("找不到 Git");
	}

	const paths: string[] = [];
	for (const file of files) {
		paths.push(file.replaceAll("\\", "/"));
	}

	const { stdout }: { stdout: string } = await gitQuery(git, [
		...gitFlags.split(" "), "ls-files", "--stage", "-z", "--error-unmatch", "--", ...paths,
	], { cwd: root, windowsHide: true, env: gitWorkspaceEnvironment(), timeout: 3_000, maxBuffer: 64 * 1024, signal });
	return createHash("sha256").update(stdout).digest("hex");
}

/**
 * 保存可复核的检查范围和版本，缺项或无法读取时禁止据此派发检查或声明通过
 * @param root 当前真实执行根
 * @param input 已批准的检查与文件范围
 * @param signal 轮次取消或活动时间耗尽信号
 */
export async function verificationVersion(
	root: string, input: TVerificationCheck, signal?: AbortSignal,
): Promise<TVerificationVersion> {
	const check: TVerificationCheck = verificationCheckSchema.parse(input);
	const scope: Hash = createHash("sha256");
	const digest: Hash = createHash("sha256");
	let remaining: number = maxBytes;
	let current: string = "工作区";
	try {
		const workspace: ISessionWorkspace = await readSessionWorkspace(root, signal);
		if (relative(workspace.executionRoot, root) !== "") {
			throw new Error("工作区已变化");
		}

		scope.update(JSON.stringify([workspace, check, verificationCommand(check), process.version]));
		const configs: Set<string> = new Set(["package.json", "package-lock.json", "yarn.lock", "pnpm-lock.yaml",
			"tsconfig.json", "eslint.config.js", "eslint.config.mjs", "eslint.config.cjs", "eslint.config.ts"]);
		const files: Set<string> = new Set(check.files);
		if (check.entry !== undefined) {
			files.add(check.entry);
		}

		for (const name of new Set([...configs, ...files])) {
			signal?.throwIfAborted();
			current = name;
			const path: string = join(root, name.replaceAll("\\", "/"));
			let content: string;
			try {
				const result: [string, number] = await contentDigest(path, remaining, signal);
				remaining -= result[1];
				content = result[0];
			} catch (error) {
				const code: unknown = error instanceof Error && "code" in error ? error.code : undefined;
				if (!configs.has(name) || files.has(name) || (check.kind === "typescript" && name === "tsconfig.json") ||
					(code !== "ENOENT" && code !== 2 && code !== 3)) {
					throw error;
				}

				content = "absent";
			}

			(configs.has(name) ? scope : digest).update(JSON.stringify([name, content]));
		}

		for (const name of dependencies(check)) {
			current = "node_modules/" + name;
			// pnpm 的依赖通常通过目录联接暴露，仅允许真实目标仍位于当前工作区
			const resolved: string = await realpath(join(root, current));
			const local: string = relative(root, resolved);
			if (local === ".." || local.startsWith(".." + sep) || isAbsolute(local)) {
				throw new Error("依赖位于工作区外");
			}

			const [content, size]: [string, number] = await contentDigest(resolved, remaining, signal);
			remaining -= size;
			scope.update(JSON.stringify([current, local, content]));
		}

		if (check.kind === "diff") {
			current = "Git 暂存区中的目标文件";
			digest.update(await indexDigest(root, check.files, signal));
		}

		signal?.throwIfAborted();
		const identity: string = scope.digest("hex");
		return { root, scope: identity, digest: digest.update(identity).digest("hex"), complete: true };
	} catch {
		signal?.throwIfAborted();
		return { root, scope: scope.digest("hex"), digest: digest.digest("hex"), complete: false,
			reason: "无法完整核对 " + current + "，请检查文件、访问边界、依赖和 16 MiB 总量上限" };
	}
}
