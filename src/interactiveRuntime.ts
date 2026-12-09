import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { isBuiltin } from "node:module";
import { constants } from "node:os";
import { fileURLToPath } from "node:url";

const ffiFlag: string = "--experimental-ffi";
const nodeRange: RegExp = /^26\.(?<minor>\d+)\.\d+$/u;

/**
 * 确保交互入口使用经过预检的 Node.js 26.x 版本
 * @param version 当前进程报告的 Node.js 版本
 */
export function validateInteractiveNode(version: string): void {
	if (Number(nodeRange.exec(version)?.groups?.["minor"] ?? -1) < 4) {
		throw new Error("交互界面需要 Node.js 26.4.0 或更高的 26.x 版本，请通过 pnpm 使用项目运行时。");
	}
}

/**
 * 为同一可信脚本生成固定的 FFI 启动选项
 * @param entry 指向 CLI 自身的文件 URL
 * @param args 用户原来的 CLI 参数
 */
export function interactiveRuntimeArguments(entry: URL, args: readonly string[]): string[] {
	const source: string = fileURLToPath(entry);
	const loader: string[] = source.endsWith(".ts") ? ["--import", import.meta.resolve("tsx")] : [];
	return [ffiFlag, ...loader, source, ...args];
}

/**
 * 在缺少 FFI 时用当前 Node 重启一次并继承终端及退出状态
 * @param entry 指向 CLI 自身的文件 URL
 * @param args 已按 CLI 参数规则校验的原始参数
 * @returns 已完成重启分支时返回 true
 */
export async function restartInteractiveRuntime(entry: URL, args: readonly string[]): Promise<boolean> {
	validateInteractiveNode(process.versions.node);
	if (isBuiltin("node:ffi")) {
		return false;
	}

	// 子进程已有固定启动选项时，若仍缺少 FFI，报告错误以防循环重启
	if (process.execArgv.includes(ffiFlag)) {
		throw new Error("当前 Node.js 无法加载 node:ffi，无法启动终端界面。");
	}

	const child: ChildProcess = spawn(process.execPath, interactiveRuntimeArguments(entry, args), {
		stdio: "inherit",
		windowsHide: true,
	});
	/**
	 * 转发监督进程收到的信号
	 * @param signal 操作系统信号
	 */
	function forward(signal: NodeJS.Signals): void {
		child.kill(signal);
	}

	process.on("SIGINT", forward);
	process.on("SIGTERM", forward);
	try {
		const [code, signal]: [number | undefined, NodeJS.Signals | undefined] =
			await once(child, "exit") as [number | undefined, NodeJS.Signals | undefined];
		process.exitCode = typeof code === "number" ? code : typeof signal === "string"
			? 128 + constants.signals[signal]
			: 1;
		return true;
	} finally {
		process.off("SIGINT", forward);
		process.off("SIGTERM", forward);
	}
}
