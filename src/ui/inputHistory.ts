import { appendFileSync, readFileSync } from "node:fs";

const historyFile: string = ".nano-cli-agent-history.jsonl";

/** 从 CLI 启动目录读取已发送的输入，跳过无法解析的记录 */
export function readInputHistory(): string[] {
	let content: string;
	try {
		content = readFileSync(historyFile, "utf8");
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
			console.warn(`无法读取输入历史（${historyFile}），将从空历史开始。`);
		}

		return [];
	}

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
 * 追加一条已发送的提问，不覆盖其他会话保存的记录
 * @param prompt 原始输入，保留空格和换行
 */
export function appendInputHistory(prompt: string): void {
	try {
		appendFileSync(historyFile, `${JSON.stringify(prompt)}\n`, { encoding: "utf8", mode: 0o600 });
	} catch {
		console.warn(`无法写入输入历史（${historyFile}），这条记录仅保留在当前会话。`);
	}
}
