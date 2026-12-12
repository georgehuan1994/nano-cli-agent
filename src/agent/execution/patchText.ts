import { PatchFailure } from "./patchResult.js";

interface IPatchRow {
	/** 该补丁行的操作前缀 */
	kind: " " | "+" | "-";
	/** 保留空白的行内容 */
	text: string;
}

interface IHunk {
	/** 用来定位修改的上一行 */
	anchor: string | undefined;
	/** 要求上下文匹配文件末尾 */
	atEnd: boolean;
	/** 有序的上下文和变更 */
	rows: IPatchRow[];
}

export type TTextPatch = {
	/** 创建普通文件 */
	kind: "add";
	/** 请求的文件路径 */
	path: string;
	/** 新文件文本 */
	text: string;
} | {
	/** 删除已经存在的文件 */
	kind: "delete";
	/** 要删除的文件路径 */
	path: string;
} | {
	/** 更新文件并可选地移动 */
	kind: "update";
	/** 要更新的文件路径 */
	path: string;
	/** 移动时的最终路径 */
	moveTo: string | undefined;
	/** 需要依序匹配的补丁段 */
	hunks: IHunk[];
};

interface ISourceLine {
	/** 原始行文本 */
	text: string;
	/** 原始换行符，文件最后一行可能为空 */
	ending: string;
}

const begin: string = "*** Begin Patch";
const end: string = "*** End Patch";
const add: string = "*** Add File: ";
const remove: string = "*** Delete File: ";
const update: string = "*** Update File: ";
const move: string = "*** Move to: ";
const endOfFile: string = "*** End of File";

/**
 * 判断当前行是否开始另一处文件修改
 * @param line 当前补丁行
 */
function isFileSection(line: string): boolean {
	return line === end || line.startsWith(add) || line.startsWith(remove) || line.startsWith(update);
}

class PatchParser {
	readonly #lines: string[];
	#position: number = 1;

	/**
	 * 解析以 Begin Patch 和 End Patch 封闭的补丁文本
	 * @param patch 模型给出的多行补丁
	 */
	public constructor(patch: string) {
		this.#lines = patch.replaceAll("\r\n", "\n").trimEnd().split("\n");
	}

	/** 解析多文件修改及上下文 */
	public parse(): TTextPatch[] {
		if (this.#lines[0] !== begin || this.#lines.at(-1) !== end) {
			throw new Error("补丁应以 *** Begin Patch 开始并以 *** End Patch 结束。");
		}

		const edits: TTextPatch[] = [];
		while (this.#position < this.#lines.length - 1) {
			const header: string = this.#take();
			if (header.startsWith(add)) {
				edits.push({ kind: "add", path: header.slice(add.length), text: this.#newFile() });
			} else if (header.startsWith(remove)) {
				edits.push({ kind: "delete", path: header.slice(remove.length) });
			} else if (header.startsWith(update)) {
				edits.push(this.#update(header.slice(update.length)));
			} else {
				throw new Error("无法识别补丁文件操作 " + header);
			}
		}

		if (edits.length === 0) {
			throw new Error("补丁没有文件操作。");
		}

		for (const edit of edits) {
			if (edit.path.trim() === "" || (edit.kind === "update" && edit.moveTo?.trim() === "")) {
				throw new Error("补丁路径不能留空。");
			}
		}

		return edits;
	}

	/** 查看下一行，未前进 */
	#peek(): string {
		const line: string | undefined = this.#lines[this.#position];
		if (line === undefined) {
			throw new Error("补丁提前结束。");
		}

		return line;
	}

	/** 读取并前进一个补丁行 */
	#take(): string {
		const line: string = this.#peek();
		this.#position++;
		return line;
	}

	/** 读取新文件附带的所有添加行 */
	#newFile(): string {
		const lines: string[] = [];
		while (!isFileSection(this.#peek())) {
			const line: string = this.#take();
			if (!line.startsWith("+")) {
				throw new Error("新建文件的每行必须使用 + 开头。");
			}

			lines.push(line.slice(1));
		}

		return lines.length === 0 ? "" : lines.join("\n") + "\n";
	}

	/**
	 * 读取更新或移动操作
	 * @param path 更新标题中的路径
	 */
	#update(path: string): TTextPatch {
		const moveTo: string | undefined = this.#peek().startsWith(move) ? this.#take().slice(move.length) : undefined;
		const hunks: IHunk[] = [];
		while (!isFileSection(this.#peek())) {
			hunks.push(this.#hunk());
		}

		if (hunks.length === 0 && moveTo === undefined) {
			throw new Error("文件更新缺少补丁段。");
		}

		return { kind: "update", path, moveTo, hunks };
	}

	/** 读取带有可选锚点和文件结尾约束的补丁段 */
	#hunk(): IHunk {
		let anchor: string | undefined;
		let atEnd: boolean = false;
		const location: string = this.#peek();
		if (location === "@@" || location.startsWith("@@ ")) {
			const hint: string = this.#take().slice(3);
			anchor = hint === "" ? undefined : hint;
		}

		const rows: IPatchRow[] = [];
		for (;;) {
			const line: string = this.#peek();
			if (line === endOfFile) {
				this.#take();
				atEnd = true;
				break;
			}

			const kind: string | undefined = line[0];
			if (kind !== " " && kind !== "+" && kind !== "-") {
				break;
			}

			rows.push({ kind, text: this.#take().slice(1) });
		}

		if (rows.length === 0) {
			throw new Error("补丁段缺少上下文或变更行。");
		}

		return { anchor, atEnd, rows };
	}
}

/**
 * 把已有内容拆成保留原始行尾的行
 * @param text 解码后的文件内容
 */
function sourceLines(text: string): ISourceLine[] {
	const parts: string[] = text.split(/(?<ending>\r?\n)/u);
	const lines: ISourceLine[] = [];
	for (let index: number = 0; index < parts.length; index += 2) {
		const value: string = parts[index] ?? "";
		const ending: string = parts[index + 1] ?? "";
		if (ending !== "" || value !== "") {
			lines.push({ text: value, ending });
		}
	}

	return lines;
}

/**
 * 在指定窗口定位唯一的原有上下文，避免同一段文字出现多次时猜测目标
 * @param source 当前文件的全部行
 * @param pattern 原始补丁匹配的文本
 * @param start 搜索起始行
 * @param atEnd 只匹配文件末尾
 * @param hunk 当前文件内从 1 开始的补丁段号
 */
function findHunk(source: ISourceLine[], pattern: string[], start: number, atEnd: boolean, hunk: number): number {
	const last: number = source.length - pattern.length;
	const first: number = atEnd ? Math.max(last, start) : start;
	let found: number = -1;
	for (let index: number = first; index <= last; index++) {
		let offset: number = 0;
		while (offset < pattern.length && source[index + offset]?.text === pattern[offset]) {
			offset++;
		}

		if (offset === pattern.length) {
			if (found >= 0) {
				throw new PatchFailure("ambiguous", "补丁上下文匹配多处，请添加更多上下文。", { hunk });
			}

			found = index;
		}
	}

	if (found < 0) {
		throw new PatchFailure("context", "补丁上下文与文件内容不匹配。", { hunk });
	}

	return found;
}

/**
 * 追加文件中的无改动行
 * @param result 正在生成的文件内容
 * @param source 来自原始文件的行
 * @param start 首个要追加的行
 * @param stop 不包含在追加范围内的结束行
 */
function appendLines(result: ISourceLine[], source: ISourceLine[], start: number, stop: number): void {
	for (let index: number = start; index < stop; index++) {
		const line: ISourceLine | undefined = source[index];
		if (line !== undefined) {
			result.push(line);
		}
	}
}

/**
 * 在原文副本上严格核对并应用每一个补丁段
 * @param text 保留原有换行的 UTF-8 文本
 * @param edit 经过解析的文件更新
 */
export function applyTextPatch(text: string, edit: Extract<TTextPatch, { kind: "update" }>): string {
	const withBom: boolean = text.startsWith("\ufeff");
	const original: ISourceLine[] = sourceLines(withBom ? text.slice(1) : text);
	const newline: string = text.includes("\r\n") ? "\r\n" : "\n";
	const hadFinal: boolean = text.endsWith("\n") || text.length === 0;
	const result: ISourceLine[] = [];
	let offset: number = 0;
	for (const [index, hunk] of edit.hunks.entries()) {
		let start: number = offset;
		if (hunk.anchor !== undefined) {
			start = findHunk(original, [hunk.anchor], offset, false, index + 1) + 1;
		}

		const before: string[] = [];
		for (const row of hunk.rows) {
			if (row.kind !== "+") {
				before.push(row.text);
			}
		}

		const position: number = before.length === 0
			? (hunk.atEnd || hunk.anchor === undefined ? original.length : start)
			: findHunk(original, before, start, hunk.atEnd, index + 1);
		appendLines(result, original, offset, position);
		let consumed: number = position;
		for (const row of hunk.rows) {
			if (row.kind === "+") {
				result.push({ text: row.text, ending: newline });
			} else {
				const existing: ISourceLine | undefined = original[consumed];
				if (row.kind === " " && existing !== undefined) {
					result.push(existing);
				}

				consumed++;
			}
		}

		offset = consumed;
	}

	appendLines(result, original, offset, original.length);
	let output: string = withBom ? "\ufeff" : "";
	for (let index: number = 0; index < result.length; index++) {
		const line: ISourceLine | undefined = result[index];
		if (line !== undefined) {
			const last: boolean = index === result.length - 1;
			const ending: string = line.ending === "" ? newline : line.ending;
			output += line.text + (last && !hadFinal ? "" : ending);
		}
	}

	return output;
}

/**
 * 原地编辑要求有效 UTF-8，移动和删除不强制将文件解码为文本
 * @param bytes 文件原始字节
 * @param edit 当前待处理的修改
 */
export function updatedText(bytes: Uint8Array, edit: TTextPatch): string | undefined {
	if (edit.kind !== "update" || edit.hunks.length === 0) {
		return undefined;
	}

	let source: string;
	try {
		source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		throw new PatchFailure("binary", "补丁更新需要 UTF-8 文本文件。");
	}

	if (source.includes("\u0000")) {
		throw new PatchFailure("binary", "补丁更新需要 UTF-8 文本文件。");
	}

	return applyTextPatch(source, edit);
}

/**
 * 将一段多文件补丁转为受控的文件操作和上下文
 * @param patch 工具提供的原始补丁
 */
export function parseTextPatch(patch: string): TTextPatch[] {
	return new PatchParser(patch).parse();
}
