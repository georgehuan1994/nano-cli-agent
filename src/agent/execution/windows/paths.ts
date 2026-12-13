import { win32 } from "node:path";

import koffi, { type LibraryHandle } from "koffi";

import type { IExecutionFailure, IResolvePathRequest, TResolvedPath } from "../types.js";

type THandle = number | bigint;
type TPathKind = "file" | "directory";
type TAccess = "read" | "update" | "delete" | "move" | "create";

interface IWin32Paths {
	/** 通过绝对路径打开 Windows 对象 */
	open: (
		path: string, access: number, share: number, attrs: number, disposition: number, flags: number, template: number,
	) => THandle;
	/** 释放本进程持有的句柄 */
	close: (handle: THandle) => number;
	/** 读取上一个 Windows API 错误号 */
	error: () => number;
	/** 获取句柄上的属性与对象编号 */
	info: (handle: THandle, output: Buffer) => number;
	/** 获得由已打开句柄指向的规范路径 */
	finalPath: (handle: THandle, output: Buffer, capacity: number, flags: number) => number;
	/** 判断驱动器是否为本机磁盘 */
	driveType: (root: string) => number;
	/** 用打开的卷句柄核对文件系统 */
	volume: (
		handle: THandle, name: number, length: number, serial: number, component: number,
		flags: number, fileSystem: Buffer, capacity: number,
	) => number;
	/** 读取实际文件句柄中的字节 */
	read: (handle: THandle, output: Buffer, length: number, amount: Buffer, overlapped: number) => number;
	/** 写入已经核验的文件句柄 */
	write: (handle: THandle, bytes: Buffer, length: number, amount: Buffer, overlapped: number) => number;
	/** 改变读写位置 */
	seek: (handle: THandle, offset: number, result: number, origin: number) => number;
	/** 按当前位置设置文件长度 */
	truncate: (handle: THandle) => number;
	/** 按实际句柄提交删除或移动 */
	setInfo: (handle: THandle, infoClass: number, value: Buffer, length: number) => number;
	/** 相对已打开的父目录句柄移动文件 */
	rename: (handle: THandle, result: Buffer, value: Buffer, length: number, infoClass: number) => number;
	/** 将 NTSTATUS 转成 Win32 错误编号 */
	dosError: (status: number) => number;
}

interface ICheckedObject {
	/** 已打开的实际对象路径 */
	path: string;
	/** 该对象的 NTFS 文件属性 */
	info: Buffer;
}

const rawHandle: unique symbol = Symbol("WindowsFileHandle");

export interface IWindowsFileHandle {
	/** 仅用于基于同一个 Win32 目录句柄操作 */
	readonly [rawHandle]: THandle;
	/** NTFS 卷与文件对象的组合身份 */
	readonly identity: string;
	/** 打开时由 NTFS 查询的文件字节数 */
	readonly size: number;
	/** NTFS 文件的硬链接数量 */
	readonly links: number;
	/**
	 * 从当前文件位置读取一块数据
	 * @param output 复用的输出缓冲区
	 */
	read(output: Buffer): number;
}

export interface IWindowsMutationHandle extends IWindowsFileHandle {
	/**
	 * 替换此已打开文件的内容
	 * @param bytes 预检过的新文件内容
	 */
	replace(bytes: Buffer): void;
	/** 将当前文件设为关闭句柄时删除 */
	remove(): void;
	/**
	 * 移动当前文件，如果目标存在则失败
	 * @param target 父目录已核验并锁定的目标文件名
	 * @param parent 目标的已验证父目录句柄
	 */
	move(target: string, parent: IWindowsFileHandle): void;
}

export class WindowsPathError extends Error {
	/** Windows API 错误号，路径策略拒绝时没有错误号 */
	public readonly code: number | undefined;
	/** 目标的内容或存在状态是否已经改变 */
	public readonly changed: boolean;

	/**
	 * 报告无法验证或操作的 Windows 对象
	 * @param message 操作失败的说明
	 * @param code Windows API 错误号
	 * @param changed 是否发生部分写入
	 */
	public constructor(message: string, code?: number, changed: boolean = false) {
		super(message);
		this.code = code;
		this.changed = changed;
	}
}

const DIRECTORY: number = 0x10;
const REPARSE_POINT: number = 0x400;
const OPEN_VERIFIED_OBJECT: number = 0x02200000;
const GENERIC_READ: number = 0x80000000;
const GENERIC_WRITE: number = 0x40000000;
const TRAVERSE_AND_INSPECT: number = 0x1000a0;
const DELETE: number = 0x00010000;
const READ_SHARE: number = 1;
const READ_WRITE_SHARE: number = 3;
const OPEN_EXISTING: number = 3;
const CREATE_NEW: number = 1;
const MAX_PATH_UNITS: number = 32768;
const reservedDevice: RegExp = /^(?:CON(?:IN\$|OUT\$)?|PRN|AUX|NUL|(?:COM|LPT)[1-9¹²³])(?:\.|$)/iu;
const unsupportedName: RegExp = /[:<>"|?*]/u;
let bindings: IWin32Paths | undefined;

/**
 * 识别无法作为普通 Win32 路径成分的控制字符
 * @param character 候选路径字符
 */
function isControl(character: string): boolean {
	return character.charCodeAt(0) < 32;
}

/** 首次访问时装载 Windows x64 的文件句柄 API */
function win32Paths(): IWin32Paths {
	if (process.platform !== "win32" || process.arch !== "x64") {
		throw new WindowsPathError("结构化文件操作需要 Windows x64。");
	}

	if (bindings === undefined) {
		const kernel: LibraryHandle = koffi.load("kernel32.dll");
		const ntdll: LibraryHandle = koffi.load("ntdll.dll");
		bindings = {
			open: kernel.func("intptr_t CreateFileW(str16,uint32_t,uint32_t,intptr_t,uint32_t,uint32_t,intptr_t)"),
			close: kernel.func("int CloseHandle(intptr_t)"),
			error: kernel.func("uint32_t GetLastError()"),
			info: kernel.func("int GetFileInformationByHandle(intptr_t,void *)"),
			finalPath: kernel.func("uint32_t GetFinalPathNameByHandleW(intptr_t,void *,uint32_t,uint32_t)"),
			driveType: kernel.func("uint32_t GetDriveTypeW(str16)"),
			volume: kernel.func(
				"int GetVolumeInformationByHandleW(intptr_t,intptr_t,uint32_t,intptr_t,intptr_t,intptr_t,void *,uint32_t)",
			),
			read: kernel.func("int ReadFile(intptr_t,void *,uint32_t,void *,intptr_t)"),
			write: kernel.func("int WriteFile(intptr_t,const void *,uint32_t,void *,intptr_t)"),
			seek: kernel.func("int SetFilePointerEx(intptr_t,int64_t,intptr_t,uint32_t)"),
			truncate: kernel.func("int SetEndOfFile(intptr_t)"),
			setInfo: kernel.func("int SetFileInformationByHandle(intptr_t,int,void *,uint32_t)"),
			rename: ntdll.func("int32_t NtSetInformationFile(intptr_t,void *,void *,uint32_t,int)"),
			dosError: ntdll.func("uint32_t RtlNtStatusToDosError(int32_t)"),
		};
	}

	return bindings;
}

/**
 * 拒绝设备、网络目录、流、盘符相对路径和 Win32 会隐式改写的名称
 * @param root CLI 确认的会话工作区
 * @param input 文件工具或命令提供的原始参数
 */
export function normalizeWindowsPath(root: string, input: string): string {
	const slashes: string = input.replaceAll("/", "\\");
	const hasDrive: boolean = /^[a-z]:\\/iu.test(slashes);
	if (slashes === "" || slashes.startsWith("\\") || (/^[a-z]:/iu.test(slashes) && !hasDrive)) {
		throw new WindowsPathError("只允许本机驱动器绝对路径或工作区相对路径。");
	}

	for (const name of (hasDrive ? slashes.slice(3) : slashes).split("\\")) {
		if (name === "" || name === "." || name === "..") {
			continue;
		}

		if (unsupportedName.test(name) || reservedDevice.test(name) || /[ .]$/u.test(name) ||
			Array.from(name).some(isControl)) {
			throw new WindowsPathError("拒绝文件设备、备用数据流或 Windows 会隐式改写的路径。");
		}
	}

	const full: string = win32.resolve(root, slashes);
	if (!/^[a-z]:\\$/iu.test(win32.parse(full).root) || full.length >= MAX_PATH_UNITS - 4) {
		throw new WindowsPathError("无法确认本机卷的绝对路径。");
	}

	return full;
}

/**
 * 保留失败时的原始 Windows 错误号
 * @param api Windows 文件 API
 * @param operation 失败的具体操作
 * @param path 已检查的实际或待检查路径
 * @param changed 是否发生部分写入
 */
function failed(api: IWin32Paths, operation: string, path: string, changed: boolean = false): WindowsPathError {
	const code: number = api.error();
	return new WindowsPathError(operation + "失败（Win32 " + String(code) + "） " + path, code, changed);
}

/**
 * 检查打开的实际对象、重解析属性和规范路径
 * @param api Windows 文件 API
 * @param handle 刚打开的目标句柄
 * @param expected 分段核验的预期完整路径
 * @param kind 要求对象是普通文件或普通目录
 */
function verify(api: IWin32Paths, handle: THandle, expected: string, kind: TPathKind): ICheckedObject {
	const info: Buffer = Buffer.alloc(52);
	if (api.info(handle, info) === 0) {
		throw failed(api, "读取文件属性", expected);
	}

	const attributes: number = info.readUInt32LE(0);
	if ((attributes & REPARSE_POINT) !== 0) {
		throw new WindowsPathError("拒绝重解析点 " + expected);
	}

	if (((attributes & DIRECTORY) !== 0) !== (kind === "directory")) {
		throw new WindowsPathError("路径对象类型与请求不符 " + expected);
	}

	const pathBuffer: Buffer = Buffer.alloc(MAX_PATH_UNITS * 2);
	const count: number = api.finalPath(handle, pathBuffer, MAX_PATH_UNITS, 0);
	if (count === 0 || count >= MAX_PATH_UNITS) {
		throw failed(api, "核验实际路径", expected);
	}

	const actual: string = pathBuffer.toString("utf16le", 0, count * 2);
	if (!actual.startsWith("\\\\?\\") || actual.slice(4).toUpperCase() !== expected.toUpperCase()) {
		throw new WindowsPathError("打开的实际路径与请求不一致 " + expected);
	}

	return { path: actual.slice(4), info };
}

/**
 * 根据操作意图选择用于打开实际句柄的访问位
 * @param access 当前文件操作
 */
function desiredAccess(access: TAccess): number {
	let result: number;
	switch (access) {
		case "read":
			result = GENERIC_READ;
			break;
		case "update":
		case "create":
			result = GENERIC_READ + GENERIC_WRITE;
			break;
		case "delete":
			result = GENERIC_READ + DELETE;
			break;
		case "move":
			result = GENERIC_READ + GENERIC_WRITE + DELETE;
			break;
	}

	return result;
}

/**
 * 将原生读写操作绑定到已核验的对象句柄
 * @param path 已打开文件的绝对路径
 * @param handle 文件在当前进程中的实时句柄
 * @param api Windows 文件 API
 * @param info 当前对象的身份和属性
 */
function assignHandle(path: string, handle: THandle, api: IWin32Paths, info: Buffer): IWindowsMutationHandle {
	/** 从正在操作的对象再次读取硬链接数 */
	function links(): number {
		const current: Buffer = Buffer.alloc(52);
		if (api.info(handle, current) === 0) {
			throw failed(api, "复验文件硬链接", path);
		}

		return current.readUInt32LE(40);
	}

	/**
	 * 读取一块实际文件数据
	 * @param output 复用的字节缓冲区
	 */
	function read(output: Buffer): number {
		const amount: Buffer = Buffer.alloc(4);
		if (api.read(handle, output, output.length, amount, 0) === 0) {
			throw failed(api, "读取文件", path);
		}

		return amount.readUInt32LE();
	}

	/**
	 * 写入准备完成的数据，再按实际长度截断
	 * @param bytes 替换后的全部内容
	 */
	function replace(bytes: Buffer): void {
		if (links() !== 1) {
			throw new WindowsPathError("结构化补丁拒绝覆写 NTFS 硬链接的共享内容 " + path);
		}

		if (api.seek(handle, 0, 0, 0) === 0) {
			throw failed(api, "定位文件", path);
		}

		const amount: Buffer = Buffer.alloc(4);
		let position: number = 0;
		while (position < bytes.length) {
			const chunk: Buffer = bytes.subarray(position, position + 65536);
			if (api.write(handle, chunk, chunk.length, amount, 0) === 0) {
				throw failed(api, "写入文件", path, position > 0);
			}

			const count: number = amount.readUInt32LE();
			if (count === 0) {
				throw new WindowsPathError("写入文件未取得进展 " + path, undefined, position > 0);
			}

			position += count;
		}

		if (api.truncate(handle) === 0) {
			throw failed(api, "设置文件长度", path, position > 0);
		}
	}

	/** 标记删除已打开的文件 */
	function remove(): void {
		const disposition: Buffer = Buffer.from([1]);
		if (api.setInfo(handle, 4, disposition, disposition.length) === 0) {
			throw failed(api, "删除文件", path);
		}
	}

	/**
	 * 移动实际打开的文件，目标已经存在时由内核拒绝
	 * @param target 已经锁定目标目录内的相对文件名
	 * @param parent 目标父目录的实际句柄
	 */
	function move(target: string, parent: IWindowsFileHandle): void {
		const filename: Buffer = Buffer.from(target, "utf16le");
		const rename: Buffer = Buffer.alloc(20 + filename.length + 2);
		rename.writeBigInt64LE(BigInt(parent[rawHandle]), 8);
		rename.writeUInt32LE(filename.length, 16);
		filename.copy(rename, 20);
		const status: number = api.rename(handle, Buffer.alloc(16), rename, rename.length, 10);
		if (status < 0) {
			const code: number = api.dosError(status);
			throw new WindowsPathError("移动文件失败（Win32 " + String(code) + "） " + path, code);
		}
	}

	const identity: string = info.subarray(28, 32).toString("hex") + ":" + info.subarray(44, 52).toString("hex");
	return {
		[rawHandle]: handle, identity, read, replace, remove, move,
		size: info.readUInt32LE(32) * 2 ** 32 + info.readUInt32LE(36),
		/** 访问时从实际对象刷新硬链接数 */
		get links(): number {
			return links();
		},
	};
}

/**
 * 持有禁止删除的目录链，在操作过程中拒绝重解析或卷变化
 * @param path 绝对目标路径
 * @param kind 目标对象类型
 * @param access 实际对象的访问意图
 * @param lockDirectories 目标尚未存在时也阻止打开目录用于写入
 * @param work 在核验窗口内执行的操作
 */
async function withPath<TResult>(
	path: string,
	kind: TPathKind,
	access: TAccess,
	lockDirectories: boolean,
	work: (path: string, handle: IWindowsMutationHandle) => TResult | Promise<TResult>,
): Promise<TResult> {
	if (!/^[a-z]:[\\/]/iu.test(path)) {
		throw new WindowsPathError("核验对象时需要本机盘符绝对路径。");
	}

	const absolute: string = normalizeWindowsPath(path, path);
	const root: string = win32.parse(absolute).root;
	const api: IWin32Paths = win32Paths();
	const driveType: number = api.driveType(root);
	if (driveType !== 3 && driveType !== 2) {
		throw new WindowsPathError("无法核验本地磁盘 " + root);
	}

	const components: string[] = absolute === root ? [] : absolute.slice(root.length).split("\\");
	const handles: THandle[] = [];
	let current: string = root;
	try {
		for (let index: number = 0; index <= components.length; index++) {
			const leaf: boolean = index === components.length;
			const type: TPathKind = leaf ? kind : "directory";
			const policy: TAccess = leaf ? access : "read";
			const disposition: number = policy === "create" ? CREATE_NEW : OPEN_EXISTING;
			// 原生创建仅在拒绝目录写入共享后启动，防止空目录在检查之后变为重解析点
			const share: number = type === "directory" && !lockDirectories ? READ_WRITE_SHARE : READ_SHARE;
			const handle: THandle = api.open(
				"\\\\?\\" + current, type === "directory" ? TRAVERSE_AND_INSPECT : desiredAccess(policy),
				share, 0, disposition, OPEN_VERIFIED_OBJECT, 0,
			);
			if (handle === -1 || handle === -1n) {
				throw failed(api, "打开实际路径", current);
			}

			handles.push(handle);
			const object: ICheckedObject = verify(api, handle, current, type);
			if (index === 0) {
				const fsType: Buffer = Buffer.alloc(32);
				if (api.volume(handle, 0, 0, 0, 0, 0, fsType, 16) === 0) {
					throw failed(api, "核验文件系统", root);
				}

				if (!fsType.toString("utf16le").startsWith("NTFS\u0000")) {
					throw new WindowsPathError("目前仅支持本机 NTFS 路径 " + root);
				}
			}

			if (leaf) {
				return await work(object.path, assignHandle(object.path, handle, api, object.info));
			}

			const component: string | undefined = components[index];
			if (component !== undefined) {
				current = win32.join(object.path, component);
			}
		}
	} finally {
		for (const handle of handles.reverse()) {
			api.close(handle);
		}
	}

	throw new WindowsPathError("无法核验实际路径 " + absolute);
}

/**
 * 在已经打开并核验的对象上执行操作
 * @param path 绝对 Windows 路径
 * @param type 请求的目标类别
 * @param work 在对象仍处于保护时执行的操作
 */
export function withVerifiedWindowsPath<TResult>(
	path: string, type: TPathKind, work: (path: string, handle: IWindowsFileHandle) => TResult | Promise<TResult>,
): Promise<TResult> {
	return withPath(path, type, "read", false, work);
}

/**
 * 打开用于写入的普通文件，并让操作使用同一个已验证句柄
 * @param path 计划中确认过的绝对目标
 * @param access 将要使用的写入形态
 * @param work 对已经打开的文件执行的操作
 */
export function withWindowsMutationFile<TResult>(
	path: string, access: Exclude<TAccess, "read">,
	work: (path: string, handle: IWindowsMutationHandle) => TResult | Promise<TResult>,
): Promise<TResult> {
	return withPath(path, "file", access, access === "create", work);
}

/**
 * 验证新文件的父目录并保持其路径稳定
 * @param path 经过语法校验的目标路径
 * @param work 预检或提交期间在安全父目录内执行的操作
 */
export function withWindowsDestination<TResult>(
	path: string, work: (path: string, parent: IWindowsFileHandle) => TResult | Promise<TResult>,
): Promise<TResult> {
	const absolute: string = normalizeWindowsPath(path, path);
	/**
	 * 根据实际父目录还原完整文件名
	 * @param directory 核验过的真实父目录
	 * @param parent 真实父目录的句柄
	 */
	function resolveDestination(directory: string, parent: IWindowsFileHandle): TResult | Promise<TResult> {
		return work(win32.join(directory, win32.basename(absolute)), parent);
	}

	return withPath(win32.dirname(absolute), "directory", "read", false, resolveDestination);
}

/**
 * 在释放句柄前返回已经核验的路径
 * @param path 打开并核验过的对象路径
 */
function actualPath(path: string): string {
	return path;
}

/**
 * 路径核验与实际读取都要区分文件缺失和无权访问
 * @param error Win32 或输入产生的故障
 */
export function windowsFileFailure(error: unknown): IExecutionFailure {
	const message: string = error instanceof Error ? error.message : "无法使用指定的文件。";
	if (error instanceof WindowsPathError && (error.code === 2 || error.code === 3)) {
		return { status: "not_found", message };
	}

	if (error instanceof WindowsPathError && error.code === 5) {
		return { status: "denied", message };
	}

	return { status: "unavailable", message };
}

/**
 * 为执行会话解析命令目录或文件工具目标
 * @param request 工作区根、原始路径和预期对象类型
 * @param signal 本次解析的取消信号
 */
export async function resolveWindowsPath(request: IResolvePathRequest, signal: AbortSignal): Promise<TResolvedPath> {
	signal.throwIfAborted();
	try {
		const absolute: string = normalizeWindowsPath(request.workspaceRoot, request.path);
		const path: string = await withVerifiedWindowsPath(absolute, request.type, actualPath);
		return { status: "resolved", path };
	} catch (error) {
		if (!(error instanceof WindowsPathError)) {
			throw error;
		}

		return windowsFileFailure(error);
	}
}
