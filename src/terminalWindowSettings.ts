import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface ITerminalWindowSize {
	/** 独立窗口打开时的字符列数 */
	readonly columns: number;
	/** 独立窗口打开时的字符行数 */
	readonly rows: number;
}

export const DEFAULT_TERMINAL_WINDOW_SIZE: ITerminalWindowSize = Object.freeze({ columns: 80, rows: 23 });
export const MAX_TERMINAL_WINDOW_DIMENSION: number = 32767;

/**
 * 验证尺寸可作为 Windows Terminal 字符网格参数
 * @param value 列数或行数
 */
function isWindowDimension(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_TERMINAL_WINDOW_DIMENSION;
}

/**
 * 解析设置中的列数和行数
 * @param input 用户输入的尺寸，例如 100×30
 */
export function parseTerminalWindowSize(input: string): ITerminalWindowSize | undefined {
	const dimensions: Record<string, string> | undefined =
		/^\s*(?<columns>\d+)\s*[x×]\s*(?<rows>\d+)\s*$/iu.exec(input)?.groups;
	const columns: number = Number(dimensions?.["columns"]);
	const rows: number = Number(dimensions?.["rows"]);
	return isWindowDimension(columns) && isWindowDimension(rows) ? { columns, rows } : undefined;
}

/** 跨工作区保存 Windows 独立窗口的启动尺寸 */
export class TerminalWindowSettings {
	private readonly path: string;

	/**
	 * 使用用户目录下独立于模型 profile 的设置文件
	 * @param path 需要覆盖时使用的设置文件路径
	 */
	public constructor(path: string = join(homedir(), ".nano-cli-agent", "window.json")) {
		this.path = path;
	}

	/** 读取下次开窗的尺寸，在文件缺失或格式无效时使用默认尺寸 */
	public async read(): Promise<ITerminalWindowSize> {
		let data: unknown;
		try {
			data = JSON.parse(await readFile(this.path, "utf8"));
		} catch (error) {
			if (error instanceof SyntaxError || error instanceof Error && "code" in error && error.code === "ENOENT") {
				return DEFAULT_TERMINAL_WINDOW_SIZE;
			}

			throw error;
		}

		if (typeof data === "object" && data && "columns" in data && "rows" in data
			&& isWindowDimension(data.columns) && isWindowDimension(data.rows)) {
			return { columns: data.columns, rows: data.rows };
		}

		return DEFAULT_TERMINAL_WINDOW_SIZE;
	}

	/**
	 * 原子替换设置文件，使同时启动的窗口只读到完整设置
	 * @param size 用户确认保存的字符网格尺寸
	 */
	public async save(size: ITerminalWindowSize): Promise<void> {
		const { columns, rows }: ITerminalWindowSize = size;
		if (!isWindowDimension(columns) || !isWindowDimension(rows)) {
			throw new RangeError("独立窗口尺寸超出有效范围。");
		}

		await mkdir(dirname(this.path), { recursive: true });
		const temporary: string = `${this.path}.${randomUUID()}.tmp`;
		try {
			await writeFile(temporary, `${JSON.stringify({ columns, rows }, undefined, "\t")}\n`, "utf8");
			await rename(temporary, this.path);
		} finally {
			// 写入或替换失败时清理临时文件，保留原尺寸
			await rm(temporary, { force: true });
		}
	}

	/** 移除自定义尺寸，使后续窗口使用随版本提供的默认值 */
	public async reset(): Promise<void> {
		await rm(this.path, { force: true });
	}
}
