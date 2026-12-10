import { once } from "node:events";
import { win32 } from "node:path";

import { withVerifiedWindowsPath } from "./paths.js";
import { assertWindowsWorkspaceOwner } from "./workspaceNative.js";
import { type TWorkspaceReply, type TWorkspaceStart, workspaceStartSchema } from "./workspaceProtocol.js";

// Linux 的依赖安装会跳过这个 Windows 原生包，这里只声明 helper 使用的固定版本接口
interface IAclSandboxChild {
	/** 子进程系统 PID */
	readonly pid: number;
	/** 等待进程退出 */
	wait(): Promise<{ exitCode: number }>;
}

interface IAclSandbox {
	/** 初始化当前目录的 ACL 约束 */
	init(): Promise<void>;
	/** 在当前工作区 ACL 范围启动程序 */
	spawn(options: { command: string; args: string[]; cwd: string; stdio: "inherit" }): Promise<IAclSandboxChild>;
	/** 释放受限令牌和相关句柄 */
	dispose(): void;
}

interface IAclModule {
	/** 按选定的写入范围配置沙箱 */
	readonly AclSandbox: new (options: {
		mode: "workspace-write"; writableDirs: string[]; writeSid: string; tempDir: unknown;
	}) => IAclSandbox;
	/** 基于真实工作区路径获得权限 SID */
	readonly workspaceWriteSid: (path: string) => string;
}

const aclModule: string = "@deepseek-ai/dsh-sandbox-windows-acl";

/**
 * 通过独立 IPC 发送生命周期消息，标准输出仅用于 payload 的字节
 * @param message 当前可信的启动或结算事实
 */
function send(message: TWorkspaceReply): Promise<void> {
	/**
	 * 等到 IPC 交付回调运行后才能退出或进入同步等待
	 * @param resolve 交付成功的回调
	 * @param reject IPC 断开或发送失败的回调
	 */
	function post(resolve: () => void, reject: (reason: Error) => void): void {
		/**
		 * 在父进程准备好读取时确认发送
		 * @param error IPC 报告的故障
		 */
		function sent(error: unknown): void {
			if (error instanceof Error) {
				reject(error);
				return;
			}

			resolve();
		}

		if (process.send === undefined || !process.connected) {
			reject(new Error("可信监督进程的 IPC 已断开。"));
			return;
		}

		process.send(message, sent);
	}

	return new Promise<void>(post);
}

/**
 * 判断两个已验证的路径是否指向同一目录
 * @param expected 监督进程已确认的路径
 * @param actual 打开的目录真实路径
 */
function samePath(expected: string, actual: string): boolean {
	return win32.relative(expected, actual) === "";
}

/** 重新读取可信监督进程的 IPC 连接状态 */
function isConnected(): boolean {
	return process.connected;
}

/**
 * 确认临时目录位于当前工作区
 * @param workspaceRoot 已确认的工作区根
 */
function requireWorkspaceTemp(workspaceRoot: string): string {
	const temp: string | undefined = process.env["TEMP"];
	const tmp: string | undefined = process.env["TMP"];
	if (temp === undefined || tmp === undefined || !win32.isAbsolute(temp) || !samePath(temp, tmp)) {
		throw new Error("TEMP 与 TMP 必须指向同一已确认的工作区临时目录。");
	}

	const relative: string = win32.relative(workspaceRoot, temp);
	if (relative === "" || relative === ".." || relative.startsWith("..\\") || win32.isAbsolute(relative)) {
		throw new Error("临时目录必须位于会话工作区内。");
	}

	return temp;
}

/**
 * 验证当前作用域、打开的真实路径与启动请求一致
 * @param config 可信监督进程传入的启动请求
 * @param sandbox 使用工作区写入范围的 DSH 后端
 * @param temporary 受限程序的工作区临时目录
 */
function startRestricted(config: TWorkspaceStart, sandbox: IAclSandbox, temporary: string): Promise<IAclSandboxChild> {
	/**
	 * 确认已打开真实根及其所有者，并在 ACL 授予期间保持目录有效
	 * @param actualRoot 工作区实际目录
	 */
	function verifyRoot(actualRoot: string): Promise<IAclSandboxChild> {
		if (!samePath(config.workspaceRoot, actualRoot)) {
			throw new Error("启动前无法确认工作区真实路径。");
		}

		assertWindowsWorkspaceOwner(actualRoot);
		/**
		 * 确认临时目录与检查时相同，随后验证目标工作目录
		 * @param actualTemp 临时目录的实际路径
		 */
		function verifyTemp(actualTemp: string): Promise<IAclSandboxChild> {
			if (!samePath(temporary, actualTemp)) {
				throw new Error("启动前无法确认工作区临时目录。");
			}

			/**
			 * 只有路径和权限就绪后才启动受限 payload
			 * @param actualCwd 子进程工作目录的实际路径
			 */
			async function grantAndSpawn(actualCwd: string): Promise<IAclSandboxChild> {
				if (!samePath(config.cwd, actualCwd) || !isConnected()) {
					throw new Error("启动前的目录校验或监督进程连接已失效。");
				}

				await sandbox.init();
				if (!isConnected()) {
					throw new Error("可信监督进程的 IPC 已断开。");
				}

				return sandbox.spawn({
					command: config.program, args: config.args, cwd: actualCwd, stdio: "inherit",
				});
			}

			return withVerifiedWindowsPath(config.cwd, "directory", grantAndSpawn);
		}

		return withVerifiedWindowsPath(temporary, "directory", verifyTemp);
	}

	if (!win32.isAbsolute(config.program)) {
		throw new Error("工作区命令必须使用已解析的程序绝对路径。");
	}

	return withVerifiedWindowsPath(config.workspaceRoot, "directory", verifyRoot);
}

/** 读取一次可信 IPC 启动请求，报告真实启动状态并等待 Windows 回收 */
async function runWorkspaceHelper(): Promise<void> {
	let sandbox: IAclSandbox | undefined;
	let launched: boolean = false;
	let reply: TWorkspaceReply;
	try {
		if (!process.connected) {
			throw new Error("工作区 helper 只接受可信 IPC 启动。");
		}

		const data: unknown[] = await once(process, "message");
		const config: TWorkspaceStart = workspaceStartSchema.parse(data[0]);
		const temporary: string = requireWorkspaceTemp(config.workspaceRoot);
		const { AclSandbox, workspaceWriteSid }: IAclModule = await import(aclModule) as IAclModule;
		sandbox = new AclSandbox({
			mode: "workspace-write", writableDirs: [config.workspaceRoot],
			writeSid: workspaceWriteSid(config.workspaceRoot),
			// 固定版本的 API 用 null 明确禁用工作区外的独立临时授权
			// eslint-disable-next-line no-restricted-syntax
			tempDir: null,
		});
		const child: IAclSandboxChild = await startRestricted(config, sandbox, temporary);
		launched = true;
		await send({ type: "started", pid: child.pid });
		// DSH 在等待时可能阻塞 JS，可信监督进程的 Job 在系统层保证回收
		const { exitCode }: { exitCode: number } = await child.wait();
		reply = { type: "exited", exitCode };
	} catch (error) {
		const message: string = error instanceof Error ? error.message : "无法启动工作区进程。";
		const api: unknown = error instanceof Error && "api" in error ? error.api : undefined;
		const code: unknown = error instanceof Error && "win32Code" in error ? error.win32Code : undefined;
		const status: Extract<TWorkspaceReply, { type: "failed" }>["status"] =
			api === "CreateProcessAsUserW" && code === 5 ? "denied"
				: launched || api === "CreateProcessAsUserW" ? "spawn_failed" : "unavailable";
		reply = { type: "failed", status, message };
	}

	try {
		sandbox?.dispose();
	} catch (error) {
		if (reply.type !== "failed") {
			reply = {
				type: "failed", status: "spawn_failed",
				message: error instanceof Error ? error.message : "工作区 helper 清理失败。",
			};
		}
	}

	try {
		await send(reply);
	} finally {
		if (process.connected) {
			process.disconnect();
		}
	}
}

/** IPC 不可用时设置进程故障状态，由外层 Job 收尾 */
function markFailure(): void {
	process.exitCode = 1;
}

await runWorkspaceHelper().catch(markFailure);
