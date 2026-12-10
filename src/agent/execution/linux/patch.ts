import { createHash, randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { type FileHandle, link, lstat, open, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";

import { z } from "zod";

import { applyTextPatch, parseTextPatch, type TTextPatch } from "../patchText.js";
import type { TApplyPatchResult, TPreparedPatch, TWriteScope } from "../types.js";
import {
	containsLinuxPath, linuxLeaf, normalizeLinuxPath, openLinuxPath, openLinuxRead, verifyLinuxPath,
} from "./paths.js";

interface ILinuxPatchChange {
	/** 操作类别 */
	readonly kind: "add" | "delete" | "update";
	/** 已核验的原始目标 */
	readonly path: string;
	/** 原始目标父目录的对象身份 */
	readonly parent: string;
	/** 移动目的地 */
	readonly target?: string | undefined;
	/** 目的地父目录的对象身份 */
	readonly targetParent?: string | undefined;
	/** 原始普通文件的对象身份 */
	readonly identity?: string | undefined;
	/** 原始文件内容的 SHA-256 */
	readonly digest?: string | undefined;
	/** 需要提交的完整文本 */
	readonly text?: string | undefined;
}

export interface ILinuxPatch {
	/** 会话固定的真实工作区 */
	readonly root: string;
	/** 预检后的变更序列 */
	readonly changes: readonly ILinuxPatchChange[];
}

const changeSchema: z.ZodType<ILinuxPatchChange> = z.strictObject({
	kind: z.enum(["add", "delete", "update"]),
	path: z.string().min(1),
	parent: z.string().min(1),
	target: z.string().min(1).optional(),
	targetParent: z.string().min(1).optional(),
	identity: z.string().min(1).optional(),
	digest: z.hex().length(64).optional(),
	text: z.string().optional(),
});

export const linuxPatchSchema: z.ZodType<ILinuxPatch> = z.strictObject({
	root: z.string().min(1),
	changes: z.array(changeSchema).min(1),
});

type TChange = ILinuxPatchChange;
type TConflict = Extract<TApplyPatchResult, { status: "conflict" | "applied" }>["conflicts"][number];
export type TLinuxPatchWriter = (plan: ILinuxPatch, scope: TWriteScope, signal: AbortSignal) =>
	Promise<TApplyPatchResult>;

interface IOriginal {
	/** Linux 文件对象的设备号和 inode */
	readonly identity: string;
	/** 原始文件权限位 */
	readonly mode: number;
	/** 原始文件内容 */
	readonly bytes: Buffer;
	/** 原始文件内容的 SHA-256 */
	readonly digest: string;
}

const maxPatchBytes: number = 16 * 1024 * 1024;

/**
 * 标识文件系统中的实际对象
 * @param stat 通过已核验句柄读到的属性
 */
function identity(stat: BigIntStats): string {
	return `${String(stat.dev)}:${String(stat.ino)}`;
}

/**
 * 读取已打开文件并限制补丁上下文大小
 * @param path 补丁要变更的普通文件
 * @param signal 当前操作的有效期
 */
async function original(path: string, signal: AbortSignal): Promise<IOriginal> {
	const descriptor: FileHandle = await openLinuxPath(path, "file");
	try {
		const before: BigIntStats = await descriptor.stat({ bigint: true });
		if (before.nlink !== 1n || before.size > maxPatchBytes) {
			throw new Error("补丁要求单硬链接且不超过 16 MiB 的普通文件。");
		}

		const file: FileHandle = await openLinuxRead(descriptor);
		try {
			const buffer: Buffer = Buffer.alloc(Number(before.size) + 1);
			let offset: number = 0;
			while (offset < buffer.length) {
				signal.throwIfAborted();
				const { bytesRead }: { bytesRead: number } = await file.read(buffer, offset, buffer.length - offset);
				if (bytesRead === 0) {
					break;
				}

				offset += bytesRead;
			}

			const after: BigIntStats = await file.stat({ bigint: true });
			if (after.nlink !== 1n || before.mtimeNs !== after.mtimeNs ||
				before.ctimeNs !== after.ctimeNs || BigInt(offset) !== before.size) {
				throw new Error("文件在核验时发生变化。");
			}

			await verifyLinuxPath(descriptor, path);
			const bytes: Buffer = buffer.subarray(0, offset);
			return { identity: identity(after), mode: Number(after.mode & 0o777n), bytes,
				digest: createHash("sha256").update(bytes).digest("hex") };
		} finally {
			await file.close();
		}
	} finally {
		await descriptor.close();
	}
}

/**
 * 拒绝任何已经存在的目标，包括符号链接
 * @param path 已定位到父目录句柄的目标
 */
async function absent(path: string): Promise<void> {
	try {
		await lstat(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return;
		}

		throw error;
	}

	throw new Error("补丁目标已经存在。");
}

/**
 * 捕获变更目录和新目标的预检状态
 * @param path 已规范化的文件路径
 * @param mustBeAbsent 新文件或移动目标要求不存在
 */
async function parentIdentity(path: string, mustBeAbsent: boolean): Promise<string> {
	const parent: FileHandle = await openLinuxPath(dirname(path), "directory");
	try {
		if (mustBeAbsent) {
			await absent(linuxLeaf(parent, path));
		}

		return identity(await parent.stat({ bigint: true }));
	} finally {
		await parent.close();
	}
}

/**
 * 预检真实对象与补丁上下文
 * @param root 固定工作区
 * @param edit 解析后的文本补丁
 * @param signal 当前工具调用的有效期
 */
async function prepareChange(root: string, edit: TTextPatch, signal: AbortSignal): Promise<TChange> {
	const path: string = normalizeLinuxPath(root, edit.path);
	const parent: string = await parentIdentity(path, edit.kind === "add");
	if (edit.kind === "add") {
		return Object.freeze({ kind: edit.kind, path, parent, text: edit.text });
	}

	const before: IOriginal = await original(path, signal);
	const target: string | undefined = edit.kind === "update" && edit.moveTo !== undefined
		? normalizeLinuxPath(root, edit.moveTo) : undefined;
	const targetParent: string | undefined = target === undefined ? undefined : await parentIdentity(target, true);
	let text: string | undefined;
	if (edit.kind === "update" && edit.hunks.length !== 0) {
		const source: string = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(before.bytes);
		if (source.includes("\u0000")) {
			throw new Error("补丁更新需要 UTF-8 文本文件。");
		}

		text = applyTextPatch(source, edit);
	}

	return Object.freeze({ kind: edit.kind, path, parent, identity: before.identity, digest: before.digest,
		target, targetParent, text });
}

/**
 * 在提交前重新核对正在使用的目录句柄
 * @param parent 打开的实际父目录
 * @param path 受影响的文件
 * @param expected 预检记录的父目录身份
 */
async function verifyParent(parent: FileHandle, path: string, expected?: string): Promise<void> {
	await verifyLinuxPath(parent, dirname(path));
	if (identity(await parent.stat({ bigint: true })) !== expected) {
		throw new Error("父目录自补丁预检以来发生变化。");
	}
}

/**
 * 复验准备修改的实际普通文件
 * @param change 冻结的补丁计划
 * @param signal 当前提交的有效期
 */
async function originalForChange(change: TChange, signal: AbortSignal): Promise<IOriginal> {
	const before: IOriginal = await original(change.path, signal);
	if (before.identity !== change.identity || before.digest !== change.digest) {
		throw new Error("文件自补丁预检以来发生变化。");
	}

	return before;
}

/**
 * 在受限 mount 或获准的宿主挂载下提交单个变更
 * @param change 从预检传来的不可变变更
 * @param signal 当前提交的有效期
 * @param applied 记录已提交的文件路径
 */
async function commit(change: TChange, signal: AbortSignal, applied: string[]): Promise<void> {
	const { path, target }: TChange = change;
	const parent: FileHandle = await openLinuxPath(dirname(path), "directory");
	try {
		await verifyParent(parent, path, change.parent);
		const leaf: string = linuxLeaf(parent, path);
		const before: IOriginal | undefined = change.kind === "add" ? undefined : await originalForChange(change, signal);
		if (change.kind === "delete") {
			signal.throwIfAborted();
			await unlink(leaf);
			applied.push(path);
			return;
		}

		const destination: string = target ?? path;
		const targetHandle: FileHandle = target === undefined ? parent
			: await openLinuxPath(dirname(target), "directory");
		const temp: string = linuxLeaf(targetHandle, `.nano-patch-${randomUUID()}`);
		let hasTemp: boolean = false;
		try {
			await verifyParent(targetHandle, destination, target === undefined ? change.parent : change.targetParent);
			const file: FileHandle = await open(temp, "wx", before === undefined ? 0o666 : 0o600);
			hasTemp = true;
			try {
				await file.writeFile(change.text ?? before?.bytes ?? "");
				if (before !== undefined) {
					await file.chmod(before.mode);
				}
			} finally {
				await file.close();
			}

			if (before !== undefined) {
				await originalForChange(change, signal);
			}

			await verifyParent(targetHandle, destination, target === undefined ? change.parent : change.targetParent);
			signal.throwIfAborted();
			const output: string = linuxLeaf(targetHandle, destination);
			if (target !== undefined || change.kind === "add") {
				// link 只在目标仍不存在时成功，保留并行创建的用户文件
				await link(temp, output);
				applied.push(destination);
				if (target !== undefined) {
					await verifyParent(parent, path, change.parent);
					await originalForChange(change, signal);
					await unlink(leaf);
					applied.push(path);
				}
			} else {
				await rename(temp, output);
				hasTemp = false;
				applied.push(path);
			}
		} finally {
			try {
				if (hasTemp) {
					await unlink(temp);
				}
			} finally {
				if (target !== undefined) {
					await targetHandle.close();
				}
			}
		}
	} finally {
		await parent.close();
	}
}

/**
 * 在选定的 Linux 挂载范围内应用整个计划
 * @param plan 预检后冻结的补丁
 * @param scope 工作区或宿主写入权限
 * @param signal 当前执行的有效期
 */
export async function executeLinuxPatch(
	plan: ILinuxPatch, scope: TWriteScope, signal: AbortSignal,
): Promise<TApplyPatchResult> {
	const applied: string[] = [];
	const conflicts: TConflict[] = [];
	for (const change of plan.changes) {
		if (scope === "workspace" && (!containsLinuxPath(plan.root, change.path) ||
			(change.target !== undefined && !containsLinuxPath(plan.root, change.target)))) {
			return { status: "denied", message: "补丁目标需要位于实际工作区内。" };
		}
	}

	for (const change of plan.changes) {
		try {
			signal.throwIfAborted();
			await commit(change, signal, applied);
		} catch (error) {
			conflicts.push({ path: change.path, message: error instanceof Error ? error.message : "补丁写入失败。" });
			if (signal.aborted) {
				break;
			}
		}
	}

	return { status: conflicts.length === 0 ? "applied" : "conflict", applied, conflicts };
}

/**
 * 预检多文件补丁并绑定实际路径与写入方式
 * @param root 当前会话工作区
 * @param patch 原始补丁文本
 * @param signal 本次只读预检的有效期
 * @param write 把冻结计划交给对应权限的 worker
 */
export async function prepareLinuxPatch(
	root: string, patch: string, signal: AbortSignal, write: TLinuxPatchWriter,
): Promise<TPreparedPatch> {
	let edits: TTextPatch[];
	try {
		edits = parseTextPatch(patch);
	} catch (error) {
		return { status: "invalid_input", message: error instanceof Error ? error.message : "补丁格式无效。" };
	}

	const changes: TChange[] = [];
	const paths: Set<string> = new Set();
	const conflicts: TConflict[] = [];
	for (const edit of edits) {
		signal.throwIfAborted();
		try {
			const change: TChange = await prepareChange(root, edit, signal);
			for (const path of change.target === undefined ? [change.path] : [change.path, change.target]) {
				if (paths.has(path)) {
					throw new Error("同一个目标在补丁中出现多次。");
				}

				paths.add(path);
			}

			changes.push(change);
		} catch (error) {
			signal.throwIfAborted();
			conflicts.push({ path: edit.path, message: error instanceof Error ? error.message : "补丁预检失败。" });
		}
	}

	const plan: ILinuxPatch = Object.freeze({ root, changes });

	/**
	 * 由实际权限对应的 worker 复验并应用补丁
	 * @param scope 当前获准使用的权限
	 * @param writeSignal 取消及收回权限信号
	 */
	function apply(scope: TWriteScope, writeSignal: AbortSignal): Promise<TApplyPatchResult> {
		if (conflicts.length > 0) {
			return Promise.resolve({ status: "conflict", applied: [], conflicts });
		}

		return write(plan, scope, writeSignal);
	}

	return { status: "prepared", paths: Object.freeze(conflicts.length > 0 ? [] : [...paths]), apply };
}
