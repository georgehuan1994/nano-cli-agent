import { realpathSync, statSync } from "node:fs";
import { win32 } from "node:path";

import { localChildEnvironment } from "../../localEnvironment.js";
import type { IExecutionFailure, ILaunchRequest, TInputMode } from "../types.js";

export interface IWindowsInvocation {
	/** 启动时确认的工作区根 */
	readonly workspaceRoot: string;
	/** 交给 Win32 启动后端的已确认目录 */
	readonly cwd: string;
	/** 已解析的可执行程序路径 */
	readonly program: string;
	/** 直接传给程序的参数数组 */
	readonly args: readonly string[];
	/** 标准流或伪控制台的输入模式 */
	readonly inputMode: TInputMode;
	/** 进程启动所需的显式环境变量 */
	readonly env: Readonly<Record<string, string>>;
	/** 使用 PowerShell 时报告实际方言 */
	readonly shell?: string | undefined;
}

interface IWindowsProgram {
	/** 已解析的可执行文件 */
	readonly path: string;
	/** 动态选择 shell 时用于报告的方言 */
	readonly dialect: "powershell-7" | "windows-powershell-5.1";
}

const inheritedKeys: readonly string[] = [
	"ALLUSERSPROFILE", "APPDATA", "LOCALAPPDATA", "OS", "PATHEXT", "PROCESSOR_ARCHITECTURE",
	"ProgramData", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "PUBLIC",
	"SystemDrive", "SystemRoot", "USERDOMAIN", "USERNAME", "USERPROFILE", "WINDIR",
	"HOMEDRIVE", "HOMEPATH", "LANG", "NUMBER_OF_PROCESSORS",
];

/**
 * 判断实际目标是否与工作区根相同或属于其子目录
 * @param root 已解析的工作区根
 * @param path 已解析的目标
 */
export function containsWindowsPath(root: string, path: string): boolean {
	const relative: string = win32.relative(root, path);
	return relative !== ".." && !relative.startsWith("..\\") && !win32.isAbsolute(relative);
}

/**
 * 查找明确位于本地盘的可执行文件，忽略商店占位别名
 * @param path 可执行文件的候选绝对路径
 */
function realProgram(path: string): string | undefined {
	if (!/^[A-Za-z]:[\\/]/u.test(path)) {
		return undefined;
	}

	try {
		const actual: string = realpathSync.native(path);
		const stat: ReturnType<typeof statSync> = statSync(actual);
		return stat.isFile() && stat.size > 0 ? actual : undefined;
	} catch {
		return undefined;
	}
}

/**
 * 取得 Windows 可以配置为系统路径的目录
 * @param environment 可信调用者的环境
 */
function systemRoot(environment: NodeJS.ProcessEnv): string {
	return environment["SystemRoot"] ?? environment["WINDIR"] ?? "C:\\Windows";
}

/**
 * 取实际存在的 PATH 目录并排除当前工作区与相对路径
 * @param environment 可信调用者的环境
 * @param root 工作区根
 */
function executableDirectories(environment: NodeJS.ProcessEnv, root: string): string[] {
	const directories: Set<string> = new Set();
	const raw: string[] = (environment["Path"] ?? environment["PATH"] ?? "").split(";");
	for (const value of raw) {
		const path: string = value.trim().replace(/^"|"$/gu, "");
		if (!/^[A-Za-z]:[\\/]/u.test(path)) {
			continue;
		}

		try {
			const actual: string = realpathSync.native(path);
			if (!containsWindowsPath(root, actual) && statSync(actual).isDirectory()) {
				directories.add(actual);
			}
		} catch {
			// PATH 中的失效目录不能作为应用程序的启动来源
		}
	}

	return [...directories];
}

/**
 * 创建传给 launcher、helper 及 payload 的环境，避免继承模型密钥和加载器配置
 * @param root 启动时确认的工作区根
 * @param scratch 本次执行使用的实际临时目录
 * @param environment 可信调用者的环境
 */
export function windowsChildEnvironment(
	root: string, scratch: string, environment: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
	const source: NodeJS.ProcessEnv = localChildEnvironment(environment);
	const child: Record<string, string> = {};
	for (const key of inheritedKeys) {
		const value: string | undefined = source[key];
		if (value !== undefined) {
			child[key] = value;
		}
	}

	const windows: string = systemRoot(source);
	const system32: string = win32.join(windows, "System32");
	child["SystemRoot"] = windows;
	child["ComSpec"] = win32.join(system32, "cmd.exe");
	child["PATHEXT"] ??= ".COM;.EXE;.BAT;.CMD";
	// 将 Nano 正在使用的 Node 放在前面，保证子命令按同一运行时启动
	child["Path"] = [...new Set([
		win32.dirname(process.execPath), system32, windows, ...executableDirectories(source, root),
	])].join(";");
	child["TEMP"] = scratch;
	child["TMP"] = scratch;
	return child;
}

/**
 * 从可信安装目录或者经过检查的 PATH 选出 PowerShell
 * @param root 启动时确认的工作区
 * @param environment 可信调用者的环境
 */
export function findShell(root: string, environment: NodeJS.ProcessEnv): IWindowsProgram | undefined {
	const directories: string[] = executableDirectories(environment, root);
	const programFiles: string | undefined = environment["ProgramW6432"] ?? environment["ProgramFiles"];
	if (programFiles !== undefined) {
		directories.unshift(win32.join(programFiles, "PowerShell", "7"));
	}

	for (const directory of directories) {
		const path: string | undefined = realProgram(win32.join(directory, "pwsh.exe"));
		if (path !== undefined && !containsWindowsPath(root, path)) {
			return { path, dialect: "powershell-7" };
		}
	}

	const legacy: string | undefined = realProgram(win32.join(
		systemRoot(environment), "System32", "WindowsPowerShell", "v1.0", "powershell.exe",
	));
	return legacy === undefined ? undefined : { path: legacy, dialect: "windows-powershell-5.1" };
}

/**
 * 在绝对的已知目录中查找真实的 Python 解释器
 * @param root 启动时确认的工作区
 * @param environment 可信调用者的环境
 */
function findPython(root: string, environment: NodeJS.ProcessEnv): string | undefined {
	for (const directory of executableDirectories(environment, root)) {
		for (const name of ["python.exe", "python3.exe"]) {
			const resolved: string | undefined = realProgram(win32.join(directory, name));
			if (resolved !== undefined && !containsWindowsPath(root, resolved)) {
				return resolved;
			}
		}
	}

	return undefined;
}

/**
 * 在保持参数边界的同时将多行及 Unicode 脚本送给两版 PowerShell
 * @param command 工具提交的原始脚本文本
 */
function encodeCommand(command: string): string {
	// PowerShell 也把弯引号作为定界符，嵌入单引号字符串时须一并转义
	const literal: string = command.replace(/['\u2018\u2019\u201a\u201b]/gu, "$&$&");
	const script: string = [
		"try {",
		"  [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
		"  [Console]::InputEncoding = [Console]::OutputEncoding",
		"  $OutputEncoding = [Console]::OutputEncoding",
		"} catch {}",
		`Invoke-Expression '${literal}'`,
		"$nanoSucceeded = $?",
		"if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }",
		"if (-not $nanoSucceeded) { exit 1 }",
	].join("\n");
	return Buffer.from(script, "utf16le").toString("base64");
}

/**
 * 将会话级请求转换为 Win32 程序、参数和受控环境
 * @param request 已通过路径检查和会话权限检查的工具请求
 * @param scratch 本次执行的临时目录
 * @param sourcePath 运行解释器时保存源码的绝对路径
 * @param environment 可信调用者的环境
 */
export function windowsInvocation(
	request: ILaunchRequest, scratch: string, sourcePath?: string, environment: NodeJS.ProcessEnv = process.env,
): IWindowsInvocation | IExecutionFailure {
	const { workspaceRoot, cwd, inputMode, action }: ILaunchRequest = request;
	const env: Readonly<Record<string, string>> = windowsChildEnvironment(workspaceRoot, scratch, environment);
	if (action.kind === "command") {
		const shell: IWindowsProgram | undefined = findShell(workspaceRoot, environment);
		if (shell === undefined) {
			return { status: "unavailable", message: "没有可用的 PowerShell。" };
		}

		const encoded: string = encodeCommand(action.command);
		if (encoded.length > 32_000) {
			return { status: "invalid_input", message: "命令超过 Windows 进程命令行长度限制。" };
		}

		return {
			workspaceRoot, cwd, inputMode, env, program: shell.path, shell: shell.dialect,
			args: [
				"-NoLogo", "-NoProfile", ...(inputMode === "none" ? ["-NonInteractive"] : []),
				"-OutputFormat", "Text", "-EncodedCommand", encoded,
			],
		};
	}

	const program: string | undefined = action.language === "javascript" ? process.execPath : findPython(
		workspaceRoot, environment,
	);
	if (program === undefined || sourcePath === undefined) {
		return { status: "unavailable", message: `没有可用的 ${action.language} 解释器或源码文件。` };
	}

	const args: readonly string[] = action.language === "python" ? ["-u", sourcePath] : [sourcePath];
	return { workspaceRoot, cwd, inputMode, env, program, args };
}
