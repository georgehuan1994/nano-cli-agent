import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const historyFile: string = ".nano-cli-agent-history.jsonl";

/**
 * 读取已保存的历史文本，仅将不存在的文件视为空历史
 * @param path 执行目录内的历史文件
 */
function readHistoryContent(path: string): string {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") {
			return "";
		}

		throw error;
	}
}

/**
 * 解析已保存的输入，跳过无效记录
 * @param content JSONL 历史文本
 */
function parseInputHistory(content: string): string[] {
	const entries: string[] = [];
	for (const line of content.split("\n")) {
		if (line.trim() === "") {
			continue;
		}

		try {
			const value: unknown = JSON.parse(line);
			if (typeof value === "string" && value.trim() !== "") {
				entries.push(value);
			}
		} catch {
			// 单条记录损坏不影响其他历史
		}
	}

	return entries;
}

/**
 * 对输入去重，保留每条输入最后一次出现的位置
 * @param entries 按提交顺序排列的输入
 */
export function deduplicateInputHistory(entries: readonly string[]): string[] {
	const latest: Set<string> = new Set<string>();
	for (const entry of entries) {
		latest.delete(entry);
		latest.add(entry);
	}

	return [...latest];
}

/**
 * 从当前执行目录读取已发送的输入，按最后一次提交的顺序去重
 * @param executionRoot 当前会话实际使用的执行根
 */
export function readInputHistory(executionRoot: string = process.cwd()): string[] {
	try {
		return deduplicateInputHistory(parseInputHistory(readHistoryContent(join(executionRoot, historyFile))));
	} catch {
		console.warn(`无法读取输入历史（${historyFile}），将从空历史开始。`);
		return [];
	}
}

/**
 * 先写入同目录的临时文件，再替换原文件
 * @param path 执行目录内的历史文件
 * @param entries 去重后的历史记录
 */
function replaceInputHistory(path: string, entries: readonly string[]): void {
	const temporaryFile: string = `${path}.${randomUUID()}.tmp`;
	const lines: string[] = [];
	for (const entry of entries) {
		lines.push(JSON.stringify(entry));
	}

	try {
		writeFileSync(temporaryFile, `${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
		renameSync(temporaryFile, path);
	} finally {
		rmSync(temporaryFile, { force: true });
	}
}

/**
 * 基于磁盘上的记录保存提问，将相同的输入移到末尾
 * @param prompt 原始输入，保留空格和换行
 * @param executionRoot 当前会话实际使用的执行根
 */
export function appendInputHistory(prompt: string, executionRoot: string = process.cwd()): void {
	const path: string = join(executionRoot, historyFile);
	try {
		const content: string = readHistoryContent(path);
		const stored: string[] = parseInputHistory(content);
		const entries: string[] = deduplicateInputHistory([...stored, prompt]);
		if (entries.length === stored.length + 1) {
			const separator: string = content === "" || content.endsWith("\n") ? "" : "\n";
			appendFileSync(path, `${separator}${JSON.stringify(prompt)}\n`, { encoding: "utf8", mode: 0o600 });
			return;
		}

		replaceInputHistory(path, entries);
	} catch {
		console.warn(`无法写入输入历史（${historyFile}），这条记录仅保留在当前会话。`);
	}
}
