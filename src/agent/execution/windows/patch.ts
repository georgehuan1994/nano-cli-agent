import { createHash } from "node:crypto";
import { win32 } from "node:path";
import { setImmediate } from "node:timers/promises";

import { z } from "zod";

import { applyTextPatch, parseTextPatch, type TTextPatch } from "../patchText.js";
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
	return Object.freeze({ identity: handle.identity, digest: createHash("sha256").update(bytes).digest("hex") });
}

/**
 * 预检新文件的父目录，拒绝覆盖已存在的对象
 * @param path 经路径语法核验的绝对目标
 */
async function absentDestination(path: string): Promise<IWindowsDestination> {
	/** 一旦成功打开现有目标即报告冲突 */
	function alreadyExists(): never {
		throw new Error("目标文件已经存在。");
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
 */
async function prepareChange(root: string, edit: TTextPatch, signal: AbortSignal): Promise<IWindowsPatchChange> {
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
			throw new Error("结构化补丁拒绝修改具有多个 NTFS 硬链接的文件。");
		}

		const bytes: Buffer = await readCurrent(handle, signal);
		let text: string | undefined;
		if (edit.kind === "update" && edit.hunks.length > 0) {
			const source: string = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
			if (source.includes("\u0000")) {
				throw new Error("补丁更新需要 UTF-8 文本文件。");
			}

			text = applyTextPatch(source, edit);
		}

		return Object.freeze({ kind: edit.kind, path: actual, target: destination?.path,
			parentIdentity: destination?.identity, expected: snapshot(handle, bytes), text });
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
 * @param applied 用于报告已发生变化的路径
 */
async function commitChange(change: IWindowsPatchChange, signal: AbortSignal, applied: string[]): Promise<void> {
	/**
	 * 在保持锁定时验证实际对象并提交写入
	 * @param path 此刻已打开的实际文件路径
	 * @param handle 用于读取与变更同一对象的句柄
	 */
	async function commit(path: string, handle: IWindowsMutationHandle): Promise<void> {
		if (change.kind === "add") {
			// CREATE_NEW 已提交对目录的变更，即使后续写入失败也要报告
			applied.push(path);
		} else {
			const current: Readonly<ISnapshot> = snapshot(handle, await readCurrent(handle, signal));
			if (handle.links !== 1 || current.identity !== change.expected?.identity ||
				current.digest !== change.expected.digest) {
				throw new Error("文件自补丁预检以来发生变化。");
			}
		}

		signal.throwIfAborted();
		if (change.kind === "delete") {
			handle.remove();
			applied.push(path);
			return;
		}

		if (change.target !== undefined) {
			/**
			 * 锁定目标父目录，直接移动已验证的原文件
			 * @param target 实际的新文件路径
			 * @param parent 新文件所属的 Win32 目录句柄
			 */
			function move(target: string, parent: IWindowsFileHandle): void {
				if (parent.identity !== change.parentIdentity) {
					throw new Error("目标目录自补丁预检以来发生变化。");
				}

				handle.move(win32.basename(target), parent);
				applied.push(path, target);
				if (change.text !== undefined) {
					handle.replace(Buffer.from(change.text));
				}
			}

			await withWindowsDestination(change.target, move);
		} else if (change.text !== undefined) {
			handle.replace(Buffer.from(change.text));
			if (change.kind !== "add") {
				applied.push(path);
			}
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
				throw new Error("目标目录自补丁预检以来发生变化。");
			}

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
	const applied: string[] = [];
	const conflicts: TConflict[] = [];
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

	for (const change of plan.changes) {
		if (signal.aborted) {
			if (applied.length === 0) {
				return { status: "cancelled", message: "补丁已取消。" };
			}

			conflicts.push({ path: change.path, message: "补丁已取消，保留已经提交的变更。" });
			break;
		}

		try {
			await commitChange(change, signal, applied);
		} catch (error) {
			if (error instanceof WindowsPathError && error.changed && !applied.includes(change.path)) {
				applied.push(change.path);
			}

			conflicts.push({ path: change.path, message: error instanceof Error ? error.message : "补丁写入失败。" });
		}
	}

	return { status: conflicts.length === 0 ? "applied" : "conflict", applied, conflicts };
}

/**
 * 在任何写入之前检查补丁所有对象，之后按实际授权范围执行
 * @param workspaceRoot 会话固定的真实工作区根
 * @param patch 模型提交的原始多行补丁
 * @param signal 初次预检的取消信号
 * @param writeWorkspace 调用受限后端写入已核验的计划
 */
export async function prepareWindowsPatch(
	workspaceRoot: string, patch: string, signal: AbortSignal, writeWorkspace: TWorkspacePatchWriter,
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
			const change: IWindowsPatchChange = await prepareChange(workspaceRoot, edit, signal);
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
			conflicts.push({ path: edit.path, message: error instanceof Error ? error.message : "补丁预检失败。" });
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
			return Promise.resolve({ status: "conflict", applied: [], conflicts });
		}

		return scope === "workspace" ? writeWorkspace(plan, writeSignal) : executePreparedPatch(plan, writeSignal);
	}

	return { status: "prepared", paths: Object.freeze(conflicts.length > 0 ? [] : paths), apply };
}
