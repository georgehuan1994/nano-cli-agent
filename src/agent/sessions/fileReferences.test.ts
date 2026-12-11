import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

import type { IListFilesInput, IReadFileInput, TListFilesResult, TReadFileResult } from "../execution/types.js";
import {
	type IFileReferenceInput, type IFileReferencePreview, listFileReferencePaths, prepareFileReferences,
	previewFileReference, type TFileReferenceFiles,
} from "./fileReferences.js";
import { type ISessionWorkspace, readSessionWorkspace } from "./workspace.js";

const execGit: typeof execFile.__promisify__ = promisify(execFile);

/** 拒绝意外发生的本地文件枚举或读取 */
function unexpectedFiles(): never {
	return assert.fail("文件选择器读取了意外的目标");
}

/** 用真实 Git 枚举根路径，重读编辑后的行段并保留实际来源 */
async function gitReferences(): Promise<void> {
	const root: string = await realpath(await mkdtemp(join(tmpdir(), "nca-git-references-")));
	const child: string = join(root, "child");
	const path: string = "工作 文档.txt";
	const absolute: string = join(root, path);
	const signal: AbortSignal = new AbortController().signal;
	const lines: string[] = ["旧的首行", "旧的第二行", "第三行"];
	/**
	 * 只允许对所选路径读取请求的真实行数
	 * @param input 文件名和需要读取的首行、页长
	 */
	function readFile(input: IReadFileInput): Promise<TReadFileResult> {
		assert.equal(input.path, absolute);
		const start: number = input.startLine ?? 1;
		const limit: number = input.maxLines ?? 100;
		const result: Extract<TReadFileResult, { status: "ok" }>["lines"] = [];
		for (let index: number = start; index < start + limit; index++) {
			const text: string | undefined = lines[index - 1];
			if (text !== undefined) {
				result.push({ line: index, text });
			}
		}

		return Promise.resolve({ status: "ok", path: input.path, lines: result });
	}

	try {
		await execGit("git", ["init", "--quiet"], { cwd: root });
		await mkdir(child);
		await writeFile(absolute, lines.join("\n"));
		await writeFile(join(root, ".gitignore"), "*.ignore\n");
		await writeFile(join(root, "保留.ignore"), "tracked");
		await writeFile(join(root, "排除.ignore"), "ignored");
		await execGit("git", ["add", "-f", "--", "保留.ignore"], { cwd: root });
		const workspace: ISessionWorkspace = await readSessionWorkspace(child);
		const files: TFileReferenceFiles = { listFiles: unexpectedFiles, readFile };
		assert.deepEqual(await listFileReferencePaths(workspace, files, signal), [".gitignore", "保留.ignore", path]);
		const preview: IFileReferencePreview = await previewFileReference(path, workspace, files, signal);
		assert.equal(preview.reference, "@\"工作 文档.txt\":L1-L3");
		assert.equal(preview.lines[1], "2  旧的第二行");

		lines[1] = "重读时的第二行";
		const prompt: string = "请看@\"工作 文档.txt\":L2-L2";
		const input: IFileReferenceInput | undefined = await prepareFileReferences(prompt, workspace, files, signal);
		assert.ok(input?.input.startsWith(prompt) === true);
		assert.match(input.input, /重读时的第二行/u);
		assert.doesNotMatch(input.input, /旧的第|第三行/u);
		assert.deepEqual(input.references, [{ path, startLine: 2, endLine: 2, resolvedThroughLine: 2, truncated: false }]);

		lines.pop();
		await assert.rejects(prepareFileReferences(preview.reference, workspace, files, signal), /行段已不存在/u);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

/** 使用已有目录游标枚举普通目录，跳过链接和 Git 元数据 */
async function pagedDirectory(): Promise<void> {
	const root: string = join(tmpdir(), "reference-pagination");
	const child: string = join(root, "sub");
	/**
	 * 记录普通工作区的翻页位置和单个子目录读取
	 * @param input 期望后端接到的目录和游标
	 */
	function listFiles(input: IListFilesInput): Promise<TListFilesResult> {
		if (input.directory === child) {
			assert.equal(input.cursor, undefined);
			return Promise.resolve({ status: "ok", directory: child,
				entries: [{ path: join(child, "内 层.txt"), type: "file" }] });
		}

		assert.equal(input.directory, root);
		if (input.cursor === "next") {
			return Promise.resolve({ status: "ok", directory: root, entries: [{ path: child, type: "directory" }] });
		}

		assert.equal(input.cursor, undefined);
		return Promise.resolve({ status: "ok", directory: root, entries: [
			{ path: join(root, ".git"), type: "directory" }, { path: join(root, "alias"), type: "symlink" },
			{ path: join(root, "first.txt"), type: "file" },
		], nextCursor: "next" });
	}

	const files: TFileReferenceFiles = { listFiles, readFile: unexpectedFiles };
	const paths: readonly string[] = await listFileReferencePaths({ executionRoot: root }, files,
		new AbortController().signal);
	assert.deepEqual(paths, ["first.txt", "sub/内 层.txt"]);
}

/** 长 Unicode 行按字节截断，失效、二进制和超预算均返回失败 */
async function invalidAndLargeReferences(): Promise<void> {
	const root: string = join(tmpdir(), "reference-limits");
	const workspace: ISessionWorkspace = { executionRoot: root };
	const wide: string = "汉".repeat(7_000);
	/**
	 * 返回大文本，并模拟二进制和已经移动的文件
	 * @param input 当前请求的绝对路径和首行
	 */
	function readFile(input: IReadFileInput): Promise<TReadFileResult> {
		if (input.path.endsWith("image.png")) {
			return Promise.resolve({ status: "binary", path: input.path, fileType: "image/png", message: "PNG" });
		}

		if (input.path.endsWith("moved.txt")) {
			return Promise.resolve({ status: "not_found", message: "文件不存在" });
		}

		return Promise.resolve({ status: "ok", path: input.path, lines: [{ text: wide, line: 1 }] });
	}

	const files: TFileReferenceFiles = { listFiles: unexpectedFiles, readFile };
	const input: IFileReferenceInput | undefined = await prepareFileReferences("@\"large.txt\":L1-L1", workspace, files);
	assert.ok(input !== undefined);
	assert.equal(input.references[0]?.truncated, true);
	assert.doesNotMatch(input.input, /\uFFFD/u);
	assert.equal(input.input.match(/汉/gu)?.length, Math.floor(16 * 1024 / 3));
	await assert.rejects(prepareFileReferences("@\"../outside\":L1-L1", workspace, files), /工作区内/u);
	await assert.rejects(prepareFileReferences("@\"image.png\":L1-L1", workspace, files), /二进制/u);
	await assert.rejects(prepareFileReferences("@\"moved.txt\":L1-L1", workspace, files), /文件不存在/u);
	await assert.rejects(prepareFileReferences("@\"large.txt\":L2-L1", workspace, files), /行段无效/u);
	await assert.rejects(prepareFileReferences("@\"large.txt\":L1-L", workspace, files), /带引号/u);
	assert.equal(await prepareFileReferences("邮件 foo@example.com 或 @ 名称", workspace, files), undefined);
	const references: string[] = [];
	for (let index: number = 0; index < 5; index++) {
		references.push(`@"large${String(index)}.txt":L1-L1`);
	}

	await assert.rejects(prepareFileReferences(references.join(" "), workspace, files), /64 KiB/u);
}

void test("Git 文件引用从子目录使用工作树根，遵守 ignore 并重读预览行段", gitReferences);
void test("普通目录 file references 复用分页并跳过链接和 Git 元数据", pagedDirectory);
void test("file references 截断长 Unicode 行并拒绝失效、二进制和超预算", invalidAndLargeReferences);
