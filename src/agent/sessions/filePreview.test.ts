import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { MAX_FILE_PAGE_BYTES } from "../execution/files.js";
import { createLinuxExecutionBackend } from "../execution/linux/backend.js";
import { ExecutionSession } from "../execution/session.js";
import type { IExecutionCallContext, IReadFileInput, TReadFileResult } from "../execution/types.js";
import { createWindowsExecutionBackend } from "../execution/windows/backend.js";
import { type IFilePreview, readFilePreview } from "./filePreview.js";
import type { ISessionWorkspace } from "./workspace.js";

/**
 * 在隔离的真实目录测试平台后端的路径核验、Unicode 截断与重新读取
 * @param context 测试结束时关闭执行会话并回收临时文件
 */
async function diskPreview(context: TestContext): Promise<void> {
	const parent: string = await realpath(await mkdtemp(join(tmpdir(), "nca-preview-")));
	const root: string = join(parent, "project");
	const workspace: ISessionWorkspace = { executionRoot: join(root, "docs"), gitRoot: root };
	const files: ExecutionSession = new ExecutionSession({
		workspaceRoot: workspace.executionRoot,
		backend: process.platform === "win32" ? createWindowsExecutionBackend() : createLinuxExecutionBackend(),
	});
	/** 关闭所有已打开的读取句柄再移除测试目录 */
	async function cleanup(): Promise<void> {
		await files.close();
		await rm(parent, { recursive: true, force: true, maxRetries: 3 });
	}

	context.after(cleanup);
	const signal: AbortSignal = new AbortController().signal;
	await mkdir(workspace.executionRoot, { recursive: true });
	const path: string = "docs/说明 #100% 中文.md";
	const target: string = join(root, path);
	await writeFile(target, "\uFEFF# 测试\r\n\r\n| 表头 |\r\n| --- |\r\n| 结果 |\r\n");
	assert.deepEqual(await readFilePreview(`./${path}`, workspace, files, signal), {
		root, path, text: "# 测试\n\n| 表头 |\n| --- |\n| 结果 |", truncated: false,
	});
	await writeFile(target, "");
	assert.deepEqual(await readFilePreview(target, workspace, files, signal), {
		root, path, text: "", truncated: false,
	});

	await writeFile(target, "汉".repeat(20_000));
	const long: IFilePreview = await readFilePreview(path, workspace, files, signal);
	assert.equal(long.truncated, true);
	assert.equal(long.text, "汉".repeat(Math.floor(MAX_FILE_PAGE_BYTES / 3)));
	await writeFile(target, "内容\n".repeat(513));
	const many: IFilePreview = await readFilePreview(path, workspace, files, signal);
	assert.equal(many.truncated, true);
	assert.equal(many.text.split("\n").length, 512);
	await writeFile(target, Buffer.from([0, 1, 2]));
	await assert.rejects(readFilePreview(path, workspace, files, signal), /二进制文件/u);
	await assert.rejects(readFilePreview("gone.md", workspace, files, signal), /文件不存在/u);

	const outside: string = join(parent, "outside");
	await mkdir(outside);
	await writeFile(join(outside, "external.md"), "不可见");
	await symlink(outside, join(root, "link"), process.platform === "win32" ? "junction" : "dir");
	await assert.rejects(readFilePreview("link/external.md", workspace, files, signal), /拒绝|无法读取/u);
}

/** 越界和已取消的请求必须在访问后端前失败，实际路径重定位也不展示 */
async function rejectOutside(): Promise<void> {
	const root: string = join(tmpdir(), "preview-project");
	const outside: string = join(`${root}-other`, "leak.txt");
	const workspace: ISessionWorkspace = { executionRoot: root };
	const signal: AbortSignal = new AbortController().signal;
	/** 拒绝任何未经检查的路径传到文件后端 */
	function forbidden(): never {
		assert.fail("不应访问文件后端");
	}

	const paths: string[] = ["", ".", ".git/config", "sub/.GIT/config", "../leak.txt", outside, "nul\0file"];
	if (process.platform === "win32") {
		paths.push("C:relative", "\\rooted", "\\\\server\\share", "note.txt:stream");
	}

	for (const path of paths) {
		await assert.rejects(readFilePreview(path, workspace, { readFile: forbidden }, signal), /工作区/u);
	}

	await assert.rejects(readFilePreview("doc.md", workspace, { readFile: forbidden }, AbortSignal.abort()),
		{ name: "AbortError" });
	/** 模拟文件后端返回与请求对象不一致的结果 */
	function moved(): Promise<TReadFileResult> {
		return Promise.resolve({ status: "ok", path: outside, lines: [{ line: 1, text: "不可见" }] });
	}

	await assert.rejects(readFilePreview("doc.md", workspace, { readFile: moved }, signal), /实际路径已变化/u);
}

/** 请求失效后，后端即使返回成功也不能向调用方交付迟到内容 */
async function cancelledPreview(): Promise<void> {
	const workspace: ISessionWorkspace = { executionRoot: join(tmpdir(), "cancel-preview") };
	const request: AbortController = new AbortController();
	/**
	 * 模拟读取期间关闭阅读器且后端忽略取消
	 * @param input 已核验路径和页长
	 * @param context 本地浏览请求携带的取消信号
	 */
	function readFile(input: IReadFileInput, context?: IExecutionCallContext): Promise<TReadFileResult> {
		assert.deepEqual(context, { abortSignal: request.signal });
		request.abort();
		return Promise.resolve({ status: "ok", path: input.path, lines: [{ line: 1, text: "过期正文" }] });
	}

	await assert.rejects(readFilePreview("doc.md", workspace, { readFile }, request.signal), { name: "AbortError" });
}

void test("readFilePreview 复用真实文件后端，有界读取、重读并拒绝链接和二进制", {
	skip: process.platform !== "linux" && (process.platform !== "win32" || process.arch !== "x64"),
}, diskPreview);
void test("readFilePreview 拦截工作区越界、Git 元数据和实际路径重定位", rejectOutside);
void test("readFilePreview 传递 AbortSignal 并丢弃取消后返回的成功结果", cancelledPreview);
