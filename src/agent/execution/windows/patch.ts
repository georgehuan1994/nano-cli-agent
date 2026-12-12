import { win32 } from "node:path";
import { setImmediate } from "node:timers/promises";

import { z } from "zod";

import { patchDigest } from "../patchEvidence.js";
import {
	commitPatch, patchConflict, PatchFailure, type PatchReceipt, preflightFailure, verifyPatchVersion,
} from "../patchResult.js";
import { parseTextPatch, type TTextPatch, updatedText } from "../patchText.js";
import type { TApplyPatchResult, TPreparedPatch, TWriteScope } from "../types.js";
import {
	type IWindowsFileHandle, type IWindowsMutationHandle, normalizeWindowsPath, WindowsPathError,
	withVerifiedWindowsPath, withWindowsDestination, withWindowsMutationFile,
} from "./paths.js";

interface ISnapshot {
	/** 标识 NTFS 文件对象 */
	identity: string;
	/** 内容的 SHA-256 散列 */
	digest: string;
}

interface IWindowsPatchChange {
	/** 已核验并冻结的绝对源文件或新文件 */
	readonly path: string;
	/** 变更类别 */
	readonly kind: "add" | "delete" | "update";
	/** 移动时的目标，省略时修改原文件 */
	readonly target?: string | undefined;
	/** 创建或移动时核验的目标父目录身份 */
	readonly parentIdentity?: string | undefined;
	/** 覆写文件时的准确新文本 */
	readonly text?: string | undefined;
	/** 存在的源文件在预检期间的身份和内容 */
	readonly expected?: Readonly<ISnapshot> | undefined;
}

export interface IWindowsPatch {
	/** 会话固定的绝对真实路径 */
	readonly workspaceRoot: string;
	/** 预检后冻结的有序文件变更 */
	readonly changes: readonly IWindowsPatchChange[];
}

/**
 * 将补丁交给同一 Windows 工作区的受限进程写入
 * @param plan 等待编排的不可变变更
 * @param signal 当前工具的退出信号
 */
export type TWorkspacePatchWriter = (plan: IWindowsPatch, signal: AbortSignal) => Promise<TApplyPatchResult>;

type TConflict = Extract<TApplyPatchResult, { status: "applied" | "conflict" }>["conflicts"][number];

interface IWindowsDestination {
	/** 目标父目录确认后的完整路径 */
	path: string;
	/** 对应父目录的实际 NTFS 身份 */
	identity: string;
}

export const windowsPatchSchema: z.ZodType<IWindowsPatch> = z.strictObject({
	workspaceRoot: z.string().min(1),
	changes: z.array(z.strictObject({
		path: z.string().min(1),
		kind: z.enum(["add", "delete", "update"]),
		target: z.string().min(1).optional(),
		parentIdentity: z.string().min(1).optional(),
		text: z.string().optional(),
		expected: z.strictObject({ identity: z.string().min(1), digest: z.hex().length(64) }).optional(),
	})).min(1),
});

/** 最大补丁预检文件大小，单文件需保留完整原文和预期新内容 */
const MAX_PATCH_FILE_BYTES: number = 16 * 1024 * 1024;

/**
 * 读取锁定句柄上的实际内容，避免在大文件检查时占用事件循环
 * @param handle 需要核对内容的文件
 * @param signal 预检或应用的取消信号
 */
async function readCurrent(handle: IWindowsFileHandle, signal: AbortSignal): Promise<Buffer> {
	const chunks: Buffer[] = [];
	const block: Buffer = Buffer.alloc(65536);
	let total: number = 0;
	for (;;) {
		signal.throwIfAborted();
		const length: number = handle.read(block);
		if (length === 0) {
			return Buffer.concat(chunks, total);
		}

		total += length;
		if (total > MAX_PATCH_FILE_BYTES) {
			throw new Error("此文件超过单次补丁预检上限 16 MiB。");
		}

		chunks.push(Buffer.from(block.subarray(0, length)));
		await setImmediate();
	}
}

/**
 * 对照持有的文件对象和其中的内容
 * @param handle 已经打开的文件
 * @param bytes 文件中的完整字节
 */
function snapshot(handle: IWindowsFileHandle, bytes: Buffer): Readonly<ISnapshot> {
	return Object.freeze({ identity: handle.identity, digest: patchDigest(bytes) });
}

/**
 * 预检新文件的父目录，拒绝覆盖已存在的对象
 * @param path 经路径语法核验的绝对目标
 */
async function absentDestination(path: string): Promise<IWindowsDestination> {
	/** 一旦成功打开现有目标即报告冲突 */
	function alreadyExists(): never {
		throw new PatchFailure("already_exists", "目标文件已经存在。");
	}

	/**
	 * 在实际父目录锁定期间检查目标不存在
	 * @param actual 完整的新文件路径
	 * @param parent 新文件所属的目录对象
	 */
	async function check(actual: string, parent: IWindowsFileHandle): Promise<IWindowsDestination> {
		try {
			await withVerifiedWindowsPath(actual, "file", alreadyExists);
		} catch (error) {
			if (error instanceof WindowsPathError && error.code === 2) {
				return { path: actual, identity: parent.identity };
			}

			throw error;
		}

		throw new Error("无法确认新文件路径 " + actual);
	}

	return withWindowsDestination(path, check);
}

/**
 * 预检路径与补丁上下文并保存提交所需的信息
 * @param root 真实工作区根
 * @param edit 经过语法解析的文件补丁
 * @param signal 预检取消信号
 * @param versions 本次补丁前模型已看到的版本
 */
async function prepareChange(
	root: string, edit: TTextPatch, signal: AbortSignal, versions?: ReadonlyMap<string, string>,
): Promise<IWindowsPatchChange> {
	const path: string = normalizeWindowsPath(root, edit.path);
	if (edit.kind === "add") {
		const destination: IWindowsDestination = await absentDestination(path);
		return Object.freeze({ kind: edit.kind, path: destination.path, parentIdentity: destination.identity,
			text: edit.text });
	}

	const destination: IWindowsDestination | undefined = edit.kind === "update" && edit.moveTo !== undefined
		? await absentDestination(normalizeWindowsPath(root, edit.moveTo))
		: undefined;
	/**
	 * 在实际打开的对象上检查文件上下文
	 * @param actual 预检验证过的文件
	 * @param handle 核对原始文件的句柄
	 */
	async function verifyChange(actual: string, handle: IWindowsFileHandle): Promise<IWindowsPatchChange> {
		if (handle.links !== 1) {
			throw new PatchFailure("denied", "结构化补丁拒绝修改具有多个 NTFS 硬链接的文件。");
		}

		const bytes: Buffer = await readCurrent(handle, signal);
		const expected: Readonly<ISnapshot> = snapshot(handle, bytes);
		verifyPatchVersion(versions?.get(actual), expected.digest);
		return Object.freeze({ kind: edit.kind, path: actual, target: destination?.path,
			parentIdentity: destination?.identity, expected, text: updatedText(bytes, edit) });
	}

	return withVerifiedWindowsPath(path, "file", verifyChange);
}

/**
 * 判断已核验的实际路径是否在固定工作区内
 * @param root 当前真实工作区
 * @param path 补丁准备使用的真实路径
 */
function isWithin(root: string, path: string): boolean {
	const prefix: string = root.endsWith("\\") ? root : root + "\\";
	return path.startsWith(prefix);
}

/**
 * 执行已经预检的一条文件变更，保留部分写入的报告
 * @param change 单个已解析目标
 * @param signal 当前补丁取消信号
 * @param receipt 报告已写入的字节和待核实的目标
 */
async function commitChange(change: IWindowsPatchChange, signal: AbortSignal, receipt: PatchReceipt): Promise<void> {
	/**
	 * 在保持锁定时验证实际对象并提交写入
	 * @param path 此刻已打开的实际文件路径
	 * @param handle 用于读取与变更同一对象的句柄
	 */
	async function commit(path: string, handle: IWindowsMutationHandle): Promise<void> {
		let before: Buffer | undefined;
		if (change.kind === "add") {
			// CREATE_NEW 已改变目录，内容完全写入前不能视作已完成
			receipt.pending(path);
		} else {
			before = await readCurrent(handle, signal);
			const current: Readonly<ISnapshot> = snapshot(handle, before);
			verifyPatchVersion(change.expected?.digest, current.digest,
				handle.links !== 1 || current.identity !== change.expected?.identity);
		}

		signal.throwIfAborted();
		if (change.kind === "delete") {
			handle.remove();
			receipt.confirm(path, undefined, before, undefined);
			return;
		}

		const after: Buffer | undefined = change.text === undefined ? before : Buffer.from(change.text);
		if (change.target !== undefined) {
			/**
			 * 锁定目标父目录，直接移动已验证的原文件
			 * @param target 实际的新文件路径
			 * @param parent 新文件所属的 Win32 目录句柄
			 */
			function move(target: string, parent: IWindowsFileHandle): void {
				if (parent.identity !== change.parentIdentity) {
					throw new PatchFailure("changed", "目标目录自补丁预检以来发生变化。");
				}

				signal.throwIfAborted();
				handle.move(win32.basename(target), parent);
				// 移动和更新是两步，第二步失败时不能将新正文计为落盘
				receipt.pending(path);
				receipt.pending(target);
				if (change.text !== undefined && after !== undefined) {
					handle.replace(after);
				}

				receipt.confirm(path, target, before, after);
			}

			await withWindowsDestination(change.target, move);
		} else if (after !== undefined) {
			try {
				handle.replace(after);
			} catch (error) {
				if (error instanceof WindowsPathError && error.changed) {
					receipt.pending(path);
				}

				throw error;
			}

			receipt.confirm(change.kind === "add" ? undefined : path, path, before, after);
		}
	}

	if (change.kind === "add") {
		/**
		 * 核对预检目录身份后才创建新文件
		 * @param path 已锁定父目录内的绝对路径
		 * @param parent 目标的父目录对象
		 */
		function create(path: string, parent: IWindowsFileHandle): Promise<void> {
			if (parent.identity !== change.parentIdentity) {
				throw new PatchFailure("changed", "目标目录自补丁预检以来发生变化。");
			}

			signal.throwIfAborted();
			return withWindowsMutationFile(path, "create", commit);
		}

		await withWindowsDestination(change.path, create);
		return;
	}

	const access: "move" | "delete" | "update" = change.target === undefined ? change.kind : "move";
	await withWindowsMutationFile(change.path, access, commit);
}

/**
 * 在获准的进程中复验实际对象并逐条提交补丁
 * @param plan 可信父进程核验并绑定的补丁计划
 * @param signal 取消信号
 * @param workspaceOnly 限制计划内的路径只属于实际工作区
 */
export async function executePreparedPatch(
	plan: IWindowsPatch, signal: AbortSignal, workspaceOnly: boolean = false,
): Promise<TApplyPatchResult> {
	if (workspaceOnly) {
		for (const change of plan.changes) {
			const source: string = normalizeWindowsPath(plan.workspaceRoot, change.path);
			const destination: string | undefined = change.target === undefined
				? undefined : normalizeWindowsPath(plan.workspaceRoot, change.target);
			if (!isWithin(plan.workspaceRoot, source) ||
				(destination !== undefined && !isWithin(plan.workspaceRoot, destination))) {
				return { status: "denied", message: "受限补丁的所有路径必须位于工作区内。" };
			}
		}
	}

	return commitPatch(plan.changes, signal, commitChange);
}

/**
 * 在任何写入之前检查补丁所有对象，之后按实际授权范围执行
 * @param workspaceRoot 会话固定的真实工作区根
 * @param patch 模型提交的原始多行补丁
 * @param signal 初次预检的取消信号
 * @param writeWorkspace 调用受限后端写入已核验的计划
 * @param versions 模型读取过的文件版本
 */
export async function prepareWindowsPatch(
	workspaceRoot: string, patch: string, signal: AbortSignal, writeWorkspace: TWorkspacePatchWriter,
	versions?: ReadonlyMap<string, string>,
): Promise<TPreparedPatch> {
	let edits: TTextPatch[];
	try {
		edits = parseTextPatch(patch);
	} catch (error) {
		return { status: "invalid_input", message: error instanceof Error ? error.message : "补丁格式无效。" };
	}

	const changes: IWindowsPatchChange[] = [];
	const paths: string[] = [];
	const seen: Set<string> = new Set();
	const conflicts: TConflict[] = [];
	for (const edit of edits) {
		signal.throwIfAborted();
		try {
			const change: IWindowsPatchChange = await prepareChange(workspaceRoot, edit, signal, versions);
			const names: string[] = [change.path];
			if (change.target !== undefined) {
				names.push(change.target);
			}

			for (const name of names) {
				const key: string = name.toUpperCase();
				if (seen.has(key)) {
					throw new Error("同一个目标在补丁中出现多次。");
				}

				seen.add(key);
				paths.push(name);
			}

			changes.push(change);
		} catch (error) {
			signal.throwIfAborted();
			conflicts.push(patchConflict(edit.path, "preflight", error));
		}
	}

	const plan: IWindowsPatch = Object.freeze({ workspaceRoot, changes: Object.freeze(changes) });
	/**
	 * 将原计划交给获准的进程
	 * @param scope 对本次补丁授予的范围
	 * @param writeSignal 撤销权限或取消时失效
	 */
	function apply(scope: TWriteScope, writeSignal: AbortSignal): Promise<TApplyPatchResult> {
		if (conflicts.length > 0) {
			return Promise.resolve(preflightFailure(edits, conflicts));
		}

		return scope === "workspace" ? writeWorkspace(plan, writeSignal) : executePreparedPatch(plan, writeSignal);
	}

	return { status: "prepared", paths: Object.freeze(conflicts.length > 0 ? [] : paths), apply };
}
