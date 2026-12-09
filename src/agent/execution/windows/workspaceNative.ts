import { createRequire } from "node:module";
import { win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type * as Koffi from "koffi";

type THandle = number | bigint;
type TGetLastError = () => number;
type TCloseHandle = (handle: THandle) => number;
type TGetCurrentProcess = () => THandle;
type TCreateJob = (securityAttributes: THandle, name: THandle) => THandle;
type TSetJobInfo = (job: THandle, kind: number, info: Buffer, size: number) => number;
type TQueryJob = (job: THandle, kind: number, info: Buffer, size: number, returned: THandle) => number;
type TOpenProcess = (access: number, inherit: number, pid: number) => THandle;
type TAssignJob = (job: THandle, process: THandle) => number;
type TTerminateJob = (job: THandle, exitCode: number) => number;
type TGetDriveType = (root: string) => number;
type TGetVolumeInfo = (
	root: string, name: THandle, nameSize: number, serial: THandle, nameLimit: THandle,
	flags: THandle, filesystem: Buffer, filesystemSize: number,
) => number;
type TLocalFree = (pointer: THandle) => THandle;
type TOpenToken = (process: THandle, rights: number, token: Buffer) => number;
type TTokenInfo = (token: THandle, kind: number, result: Buffer | THandle, size: number, returned: Buffer) => number;
type TGetOwner = (
	path: string, objectType: number, securityInfo: number, owner: Buffer, group: THandle,
	dacl: THandle, sacl: THandle, descriptor: Buffer,
) => number;
type TEqualSid = (left: THandle, right: THandle) => number;

interface IKernelBindings {
	/** 返回最近的 Win32 错误码 */
	getLastError: TGetLastError;
	/** 关闭系统句柄 */
	closeHandle: TCloseHandle;
	/** 获取当前进程伪句柄 */
	getCurrentProcess: TGetCurrentProcess;
	/** 创建匿名且不可继承的 Job */
	createJob: TCreateJob;
	/** 写入 Job 的限制 */
	setJobInfo: TSetJobInfo;
	/** 读取 Job 的进程计数 */
	queryJob: TQueryJob;
	/** 获取可信 helper 进程的短期句柄 */
	openProcess: TOpenProcess;
	/** 将进程纳入 Job */
	assignJob: TAssignJob;
	/** 终止 Job 中全部进程 */
	terminateJob: TTerminateJob;
	/** 查询盘符是否属于本机固定卷 */
	getDriveType: TGetDriveType;
	/** 读取卷的文件系统类型 */
	getVolumeInfo: TGetVolumeInfo;
	/** 释放 GetNamedSecurityInfoW 返回的安全描述符 */
	localFree: TLocalFree;
}

interface ISecurityBindings {
	/** 打开当前进程的用户 token */
	openProcessToken: TOpenToken;
	/** 获取 token 的用户或默认所有者 SID */
	getTokenInfo: TTokenInfo;
	/** 获取工作区真实目录的所有者 SID */
	getOwner: TGetOwner;
	/** 判断两个 SID 是否一致 */
	equalSid: TEqualSid;
}

const requireNative: NodeJS.Require = createRequire(import.meta.url);
let kernelBindings: IKernelBindings | undefined;
let securityBindings: ISecurityBindings | undefined;

/** 首次使用时载入 Windows x64 的 Kernel32 函数 */
function kernel(): IKernelBindings {
	if (kernelBindings !== undefined) {
		return kernelBindings;
	}

	const koffi: typeof Koffi = requireNative("koffi") as typeof Koffi;
	const dll: Koffi.LibraryHandle = koffi.load("kernel32.dll");
	kernelBindings = {
		getLastError: dll.func("uint32_t __stdcall GetLastError()") as TGetLastError,
		closeHandle: dll.func("int __stdcall CloseHandle(uintptr_t)") as TCloseHandle,
		getCurrentProcess: dll.func("uintptr_t __stdcall GetCurrentProcess()") as TGetCurrentProcess,
		createJob: dll.func("uintptr_t __stdcall CreateJobObjectW(uintptr_t, uintptr_t)") as TCreateJob,
		setJobInfo: dll.func("int __stdcall SetInformationJobObject(uintptr_t, int, void *, uint32_t)") as TSetJobInfo,
		queryJob: dll.func(
			"int __stdcall QueryInformationJobObject(uintptr_t, int, void *, uint32_t, uintptr_t)",
		) as TQueryJob,
		openProcess: dll.func("uintptr_t __stdcall OpenProcess(uint32_t, int, uint32_t)") as TOpenProcess,
		assignJob: dll.func("int __stdcall AssignProcessToJobObject(uintptr_t, uintptr_t)") as TAssignJob,
		terminateJob: dll.func("int __stdcall TerminateJobObject(uintptr_t, uint32_t)") as TTerminateJob,
		getDriveType: dll.func("uint32_t __stdcall GetDriveTypeW(str16)") as TGetDriveType,
		getVolumeInfo: dll.func(
			"int __stdcall GetVolumeInformationW(str16, uintptr_t, uint32_t, uintptr_t, uintptr_t, uintptr_t,"
			+ " void *, uint32_t)",
		) as TGetVolumeInfo,
		localFree: dll.func("uintptr_t __stdcall LocalFree(uintptr_t)") as TLocalFree,
	};
	return kernelBindings;
}

/** 首次校验所有者时载入 Advapi32 安全函数 */
function security(): ISecurityBindings {
	if (securityBindings !== undefined) {
		return securityBindings;
	}

	const koffi: typeof Koffi = requireNative("koffi") as typeof Koffi;
	const dll: Koffi.LibraryHandle = koffi.load("advapi32.dll");
	securityBindings = {
		openProcessToken: dll.func("int __stdcall OpenProcessToken(uintptr_t, uint32_t, void *)") as TOpenToken,
		getTokenInfo: dll.func(
			"int __stdcall GetTokenInformation(uintptr_t, int, void *, uint32_t, void *)",
		) as TTokenInfo,
		getOwner: dll.func(
			"uint32_t __stdcall GetNamedSecurityInfoW(str16, int, uint32_t, void *, uintptr_t,"
			+ " uintptr_t, uintptr_t, void *)",
		) as TGetOwner,
		equalSid: dll.func("int __stdcall EqualSid(uintptr_t, uintptr_t)") as TEqualSid,
	};
	return securityBindings;
}

/**
 * 构造包含可定位原生错误码的错误
 * @param api 失败的 Win32 API 名称
 * @param code Win32 错误码
 */
function win32Error(api: string, code: number = kernel().getLastError()): Error {
	return new Error(`${api} 失败（Win32 ${String(code)}）`);
}

/**
 * 查询当前用户或默认所有者是否与工作区 SID 一致
 * @param token 当前进程 token
 * @param kind TokenUser 或 TokenOwner
 * @param expectedOwner 目录实际所有者 SID
 */
function hasOwner(token: THandle, kind: number, expectedOwner: bigint): boolean {
	const returned: Buffer = Buffer.alloc(4);
	const api: ISecurityBindings = security();
	api.getTokenInfo(token, kind, 0, 0, returned);
	const size: number = returned.readUInt32LE();
	if (size === 0) {
		throw win32Error("GetTokenInformation");
	}

	const info: Buffer = Buffer.alloc(size);
	if (api.getTokenInfo(token, kind, info, info.length, returned) === 0) {
		throw win32Error("GetTokenInformation");
	}

	return api.equalSid(info.readBigUInt64LE(), expectedOwner) !== 0;
}

/**
 * 确认目录位于本机 NTFS 固定盘且由当前 token 的用户或默认所有者拥有
 * @param path 已由调用方打开并固定的工作区真实目录
 * @throws 卷、所有者或路径不符合当前后端的授予条件
 */
export function assertWindowsWorkspaceOwner(path: string): void {
	const root: string = win32.parse(path).root;
	const native: IKernelBindings = kernel();
	if (!/^[A-Za-z]:\\$/u.test(root) || path.toLowerCase() === root.toLowerCase()
		|| native.getDriveType(root) !== 3) {
		throw new Error(`工作区必须是本机固定盘上的子目录：${path}`);
	}

	const filesystem: Buffer = Buffer.alloc(64);
	if (native.getVolumeInfo(root, 0, 0, 0, 0, 0, filesystem, filesystem.length / 2) === 0) {
		throw win32Error("GetVolumeInformationW");
	}

	if (filesystem.toString("utf16le").split("\u0000", 1)[0] !== "NTFS") {
		throw new Error(`工作区必须位于 NTFS 卷：${path}`);
	}

	const api: ISecurityBindings = security();
	const tokenSlot: Buffer = Buffer.alloc(8);
	if (api.openProcessToken(native.getCurrentProcess(), 0x0008, tokenSlot) === 0) {
		throw win32Error("OpenProcessToken");
	}

	const token: bigint = tokenSlot.readBigUInt64LE();
	const sidSlot: Buffer = Buffer.alloc(8);
	const descriptorSlot: Buffer = Buffer.alloc(8);
	try {
		const result: number = api.getOwner(path, 1, 1, sidSlot, 0, 0, 0, descriptorSlot);
		if (result !== 0) {
			throw win32Error("GetNamedSecurityInfoW", result);
		}

		const owner: bigint = sidSlot.readBigUInt64LE();
		if (owner === 0n || !(hasOwner(token, 1, owner) || hasOwner(token, 4, owner))) {
			throw new Error(`当前 Windows 账号不是工作区所有者：${path}`);
		}
	} finally {
		const descriptor: bigint = descriptorSlot.readBigUInt64LE();
		if (descriptor !== 0n) {
			native.localFree(descriptor);
		}

		native.closeHandle(token);
	}
}

/** 由监督 Node 独占的外层 Job，监督进程退出时由 Windows 回收整组进程 */
export class WindowsWorkspaceJob {
	readonly #api: IKernelBindings = kernel();
	#handle: THandle | undefined;

	/** 创建禁止 breakaway 的匿名 kill-on-close Job */
	public constructor() {
		const handle: THandle = this.#api.createJob(0, 0);
		if (handle === 0 || handle === 0n) {
			throw win32Error("CreateJobObjectW");
		}

		this.#handle = handle;
		// x64 JOBOBJECT_EXTENDED_LIMIT_INFORMATION 中的 LimitFlags 位于偏移 16
		const limits: Buffer = Buffer.alloc(144);
		limits.writeUInt32LE(0x00002000, 16);
		if (this.#api.setJobInfo(handle, 9, limits, limits.length) === 0) {
			const error: Error = win32Error("SetInformationJobObject");
			this.close();
			throw error;
		}
	}

	/**
	 * 将空闲的可信 helper 放进 Job，必须在启动请求经 IPC 交给它之前完成
	 * @param pid 当前监督进程刚创建的 helper PID
	 */
	public assign(pid: number): void {
		const process: THandle = this.#api.openProcess(0x0101, 0, pid);
		if (process === 0 || process === 0n) {
			throw win32Error("OpenProcess");
		}

		try {
			if (this.#handle === undefined || this.#api.assignJob(this.#handle, process) === 0) {
				throw win32Error("AssignProcessToJobObject");
			}
		} finally {
			this.#api.closeHandle(process);
		}
	}

	/** 请求回收 helper 以及尚未退出的受限进程树 */
	public terminate(): void {
		if (this.#handle !== undefined && this.#api.terminateJob(this.#handle, 1) === 0) {
			throw win32Error("TerminateJobObject");
		}
	}

	/** 等到各级进程均消失，再允许调用者交回退出状态 */
	public async waitUntilEmpty(): Promise<void> {
		const information: Buffer = Buffer.alloc(48);
		const deadline: number = performance.now() + 10_000;
		while (this.#handle !== undefined) {
			if (this.#api.queryJob(this.#handle, 1, information, information.length, 0) === 0) {
				throw win32Error("QueryInformationJobObject");
			}

			if (information.readUInt32LE(40) === 0) {
				return;
			}

			if (performance.now() > deadline) {
				throw new Error("无法在期限内确认 Windows Job 的进程均已退出。");
			}

			await delay(10);
		}
	}

	/** 释放监督方独占的 Job 句柄，系统关闭时同样会回收全部成员 */
	public close(): void {
		const handle: THandle | undefined = this.#handle;
		this.#handle = undefined;
		if (handle !== undefined && this.#api.closeHandle(handle) === 0) {
			throw win32Error("CloseHandle");
		}
	}
}
