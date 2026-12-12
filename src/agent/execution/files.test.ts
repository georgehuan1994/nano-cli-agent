import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

import { asSchema, type ToolCallOptions, type ToolSet } from "ai";
import { z } from "zod";

import { MockExecutionBackend } from "../../eval/multi/backend.js";
import { createExecutionTools } from "../tools/execution.js";
import { createTools } from "../tools/registry.js";
import { createFileBackend, type IDirectoryContents, type ITextFileReader, MAX_FILE_PAGE_BYTES } from "./files.js";
import { createLinuxExecutionBackend } from "./linux/backend.js";
import { ExecutionSession } from "./session.js";
import type {
	IExecutionBackend, IFileBackend, ISearchFilesInput, TFindFilesResult, TReadFileResult,
	TSearchFilesResult,
} from "./types.js";
import { createWindowsExecutionBackend } from "./windows/backend.js";

const execGit: typeof execFile.__promisify__ = promisify(execFile);

/** 用同名实现、调用者、邻近测试和中文空格路径核对过滤及完整分页 */
async function locateImplementation(): Promise<void> {
	const root: string = join(tmpdir(), "virtual-project");
	const backend: MockExecutionBackend = new MockExecutionBackend({
		"另一个": { "send.ts": "export function send() {}" },
		"中文 目录": {
			"send.ts": "前文\nexport function send() {}\n后文\nsend()",
			"send.test.ts": "test send()",
			"caller.ts": "send()",
			"binary.ts": "send()\0",
			"notes.md": "send()",
		},
	}, [], []);
	const session: ExecutionSession = new ExecutionSession({ workspaceRoot: root, backend });
	const directory: string = "中文 目录";
	const client: string = join(root, directory, "caller.ts");
	const nearby: string = join(root, directory, "send.test.ts");
	const target: string = join(root, directory, "send.ts");
	try {
		assert.equal(session.gitWorkspace, undefined);
		const first: TFindFilesResult = await session.findFiles({ glob: "**/send.ts", limit: 1 });
		assert.equal(first.status, "ok");
		assert.equal(first.source, "directory");
		assert.equal(first.truncatedBy, "limit");
		assert.deepEqual(first.files, [target]);
		assert.ok(first.nextCursor !== undefined);
		const next: TFindFilesResult = await session.findFiles({ glob: "**/send.ts", cursor: first.nextCursor });
		assert.equal(next.status, "ok");
		assert.deepEqual(next.files, [join(root, "另一个", "send.ts")]);
		assert.equal(next.nextCursor, undefined);
		assert.equal((await session.findFiles({ glob: "*.md", cursor: first.nextCursor })).status, "invalid_input");

		const input: ISearchFilesInput = { query: "send()", directory, glob: "**/*.ts", mode: "files", limit: 2 };
		const names: TSearchFilesResult = await session.searchFiles(input);
		assert.equal(names.status, "ok");
		assert.deepEqual(names.files, [client, nearby]);
		assert.deepEqual(names.matches, []);
		assert.equal(names.skipped?.binary, 1);
		assert.equal(names.skipped.filtered, 1);
		assert.ok(names.nextCursor !== undefined);
		const last: TSearchFilesResult = await session.searchFiles({ ...input, cursor: names.nextCursor });
		assert.equal(last.status, "ok");
		assert.deepEqual(last.files, [target]);
		assert.equal(last.nextCursor, undefined);
		for (const change of [{ query: "send" }, { directory: "." }, { mode: "lines" } as const, { glob: "*.ts" },
			{ contextLines: 1 }]) {
			assert.equal((await session.searchFiles({ ...input, ...change, cursor: names.nextCursor })).status,
				"invalid_input");
		}

		const lines: ISearchFilesInput = { ...input, mode: "lines", glob: "send.ts", contextLines: 1, limit: 1 };
		const one: TSearchFilesResult = await session.searchFiles(lines);
		assert.equal(one.status, "ok");
		assert.deepEqual(one.matches, [{ path: target, line: 2, text: "export function send() {}",
			before: [{ line: 1, text: "前文" }], after: [{ line: 3, text: "后文" }] }]);
		assert.ok(one.nextCursor !== undefined);
		const two: TSearchFilesResult = await session.searchFiles({ ...lines, cursor: one.nextCursor });
		assert.equal(two.status, "ok");
		assert.deepEqual(two.matches, [{ path: target, line: 4, text: "send()",
			before: [{ line: 3, text: "后文" }], after: [] }]);
		assert.equal(two.nextCursor, undefined);
		assert.equal((await session.findFiles({}, { abortSignal: AbortSignal.abort() })).status, "cancelled");
	} finally {
		await session.close();
	}
}

/** 分页拼回跨 UTF-8 解码缓冲区的同一行，并按调用时的预算续读 */
async function continueLongLines(): Promise<void> {
	const path: string = "large.ts";
	const source: string = "汉🙂".repeat(12_000);
	const backend: MockExecutionBackend = new MockExecutionBackend({ [path]: source + "\r\n末行" }, [], []);
	const session: ExecutionSession = new ExecutionSession({ workspaceRoot: tmpdir(), backend });
	let budget: number = 3;
	/** 用变化的模型余量测试调用时才计算页长 */
	function remaining(): number {
		return budget;
	}

	try {
		const tools: ReturnType<typeof createExecutionTools> = createExecutionTools(session, remaining);
		const first: TReadFileResult = await tools.readFile.execute({ path }, { toolCallId: "read-1", messages: [] });
		assert.equal(first.status, "ok");
		assert.equal(first.truncatedBy, "budget");
		assert.deepEqual(first.lines, [{ line: 1, text: "汉🙂汉", startColumn: 1, endColumn: 3 }]);
		assert.equal(first.nextLine, 1);
		assert.equal(first.nextColumn, 4);
		budget = 16_000;
		let column: number = 4;
		let joined: string = first.lines[0]?.text ?? "";
		for (;;) {
			const page: TReadFileResult = await tools.readFile.execute({ path, startLine: 1, startColumn: column,
				maxLines: 1 }, { toolCallId: "read-next", messages: [] });
			assert.equal(page.status, "ok");
			const part: typeof page.lines[number] | undefined = page.lines[0];
			assert.ok(part);
			assert.equal(part.startColumn, column);
			assert.ok(Buffer.byteLength(part.text) <= MAX_FILE_PAGE_BYTES);
			joined += part.text;
			if (page.nextColumn === undefined) {
				assert.equal(page.nextLine, 2);
				break;
			}

			assert.equal(page.truncatedBy, "bytes");
			assert.equal(page.nextColumn, column + Array.from(part.text).length);
			column = page.nextColumn;
		}

		assert.equal(joined, source);
		assert.equal((await session.readFile({ path, startLine: 2, startColumn: 4 })).status, "invalid_input");
	} finally {
		await session.close();
	}
}

/** 超长行搜索报告跳过原因，前后正常命中与可回查列号都得到保留 */
async function retainOtherMatches(): Promise<void> {
	const path: string = "overflow.ts";
	const source: string = "x".repeat(600) + "needle\n" + "x".repeat(4 * 1024 * 1024 + 1) + "\nneedle";
	const backend: MockExecutionBackend = new MockExecutionBackend({ [path]: source }, [], []);
	const session: ExecutionSession = new ExecutionSession({ workspaceRoot: tmpdir(), backend });
	try {
		const result: TSearchFilesResult = await session.searchFiles({ query: "needle" });
		assert.equal(result.status, "ok");
		assert.equal(result.skipped?.longLine, 1);
		assert.equal(result.clipped, true);
		assert.equal(result.matches.length, 2);
		const hit: typeof result.matches[number] | undefined = result.matches[0];
		assert.ok(hit !== undefined);
		assert.equal(hit.line, 1);
		assert.equal(hit.startColumn, 537);
		assert.match(hit.text, /needle/u);
		assert.equal(result.matches[1]?.line, 3);
		const read: TReadFileResult = await session.readFile({ path, startColumn: hit.startColumn, maxLines: 1 });
		assert.equal(read.status, "ok");
		assert.equal(read.lines[0]?.text, hit.text);
	} finally {
		await session.close();
	}
}

/** 不可读目录有提示，路径过滤不打开无关文件，长行首段无需读到文件尾 */
async function stopEarly(): Promise<void> {
	const root: string = join(tmpdir(), "fixtures");
	let reads: number = 0;
	/** 模拟目录中的普通文件 */
	function yes(): boolean {
		return true;
	}

	/** 模拟目录中没有链接 */
	function no(): boolean {
		return false;
	}

	/**
	 * 模拟不可读的首个子目录
	 * @param path 实际进入的目录
	 */
	function directory(path: string): Promise<IDirectoryContents> {
		if (path !== root) {
			throw new Error("EACCES");
		}

		return Promise.resolve({ path, children: [
			{ name: "a", isDirectory: yes, isFile: no, isSymbolicLink: no },
			{ name: "b.md", isDirectory: no, isFile: yes, isSymbolicLink: no },
			{ name: "c.ts", isDirectory: no, isFile: yes, isSymbolicLink: no },
		] });
	}

	/**
	 * 用单次读取验证提前返回
	 * @param buffer 存放首个缓冲区的内容
	 */
	function read(buffer: Buffer): number {
		reads++;
		assert.equal(reads, 1);
		buffer.fill("c");
		return buffer.length;
	}

	/**
	 * 记录实际打开的文件
	 * @param path 文件位置
	 * @param consume 生产后端的文本读取回调
	 */
	function file<T>(path: string, consume: (actual: string, reader: ITextFileReader) => Promise<T>): Promise<T> {
		assert.equal(path, join(root, "c.ts"));
		return consume(path, { read });
	}

	/** 测试不应请求写入或遇到未处理的读取失败 */
	function unexpected(): never {
		return assert.fail("不应请求额外操作");
	}

	const backend: Required<IFileBackend> = createFileBackend({
		directory, file, join, relative, separator: sep, failure: unexpected, preparePatch: unexpected,
	});
	const signal: AbortSignal = new AbortController().signal;
	const found: TFindFilesResult = await backend.findFiles({ path: root, workspaceRoot: root, glob: "*.ts" }, signal);
	assert.equal(found.status, "ok");
	assert.deepEqual(found.skipped, { unreadable: 1, filtered: 1 });
	assert.equal(reads, 0);
	const result: TReadFileResult = await backend.readFile({ workspaceRoot: root, path: join(root, "c.ts") }, signal);
	assert.equal(result.status, "ok");
	assert.equal(result.nextColumn, MAX_FILE_PAGE_BYTES + 1);
	assert.equal(result.versionCoverage, "partial");
	assert.equal(result.version, undefined);
	assert.equal(reads, 1);
}

/** 在子目录执行查询，Git 过滤及只读审阅均不得改变索引 */
async function queryGit(): Promise<void> {
	const root: string = await realpath(await mkdtemp(join(tmpdir(), "nca-files-")));
	const child: string = join(root, "源码 路径");
	const path: string = join(child, "entry.ts");
	const other: string = join(child, "other.ts");
	const backend: IExecutionBackend = process.platform === "win32" ? createWindowsExecutionBackend()
		: createLinuxExecutionBackend();
	const session: ExecutionSession = new ExecutionSession({ workspaceRoot: child, backend });
	try {
		await mkdir(child);
		const tools: ToolSet = createTools(undefined, undefined, undefined, session);
		const git: ToolSet[string] | undefined = tools["readGit"];
		assert.ok(git?.execute && git.inputSchema instanceof z.ZodType);
		assert.equal(asSchema(git.inputSchema).jsonSchema.type, "object");
		assert.equal(git.inputSchema.safeParse({ action: "diff" }).success, false);
		assert.equal(git.inputSchema.safeParse({ action: "status", path }).success, false);
		assert.equal(git.inputSchema.safeParse({ action: "diff", path, args: ["--cached"] }).success, false);
		const options: ToolCallOptions = { toolCallId: "status", messages: [] };
		assert.deepEqual(await git.execute({ action: "status" }, options),
			{ status: "unavailable", message: "当前目录没有可查询的 Git 工作树。" });
		await execGit("git", ["init", "--quiet"], { cwd: root });
		await writeFile(join(root, ".gitignore"), "ignored/\nentry.ts\n");
		await mkdir(join(child, "ignored"));
		await writeFile(join(child, "ignored", "other.ts"), "target");
		await writeFile(path, "staged target\n");
		await writeFile(join(child, "missing.ts"), "removed");
		await execGit("git", ["add", "-f", "--", "entry.ts", "missing.ts"], { cwd: child });
		await rm(join(child, "missing.ts"));
		await writeFile(path, "edited target\n");
		await writeFile(other, "untracked target\n");
		const index: Buffer = await readFile(join(root, ".git", "index"));
		const found: TFindFilesResult = await session.findFiles({ glob: "**/*.ts" });
		assert.equal(found.status, "ok");
		assert.equal(found.source, "git");
		assert.equal(found.skipped?.unreadable, 1);
		assert.deepEqual(found.files, [path, other]);
		for (const item of found.files) {
			assert.equal((await session.readFile({ path: item })).status, "ok");
		}

		const matches: TSearchFilesResult = await session.searchFiles({ query: "target", mode: "files" });
		assert.equal(matches.status, "ok");
		assert.deepEqual(matches.files, [path, other]);
		const status: string = JSON.stringify(await git.execute({ action: "status" }, options));
		assert.match(status, /"staged":true,"unstaged":true/u);
		assert.match(status, /"untracked":true/u);
		const diff: string = JSON.stringify(await git.execute({ action: "diff", path }, options));
		assert.match(diff, /staged · ready.*unstaged · ready/u);
		assert.match(diff, /edited target/u);
		const absent: unknown = await git.execute({ action: "diff", path: join(root, "absent.ts") }, options);
		assert.deepEqual(absent, { status: "not_found", message: "当前无此文件的 Git 变更。" });
		assert.deepEqual(await readFile(join(root, ".git", "index")), index);
	} finally {
		await session.close();
		await rm(root, { recursive: true, force: true });
	}
}

void test("findFiles 和 searchFiles 在同名实现中定位调用者和测试并拒绝错用 cursor", locateImplementation);
void test("readFile 对长 Unicode 行按字节及当前模型预算续读", continueLongLines);
void test("searchFiles 跳过超长行仍保留前后命中和可回查的列号", retainOtherMatches);
void test("findFiles 标注不可读目录，readFile 读满一页后停止读取", stopEarly);
void test("readGit 区分两处改动，子目录 findFiles 保留可直接读取的路径和 Git 索引字节",
	{ skip: process.arch !== "x64" || !["linux", "win32"].includes(process.platform) }, queryGit);
