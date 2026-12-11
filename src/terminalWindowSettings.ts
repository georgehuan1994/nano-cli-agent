import {
	type ISettingsFile, MAX_TERMINAL_WINDOW_DIMENSION, readUserSettings, type TUserSettings,
	updateUserSettings, userSettingsPath,
} from "./settings.js";

export { MAX_TERMINAL_WINDOW_DIMENSION } from "./settings.js";

export interface ITerminalWindowSize {
	/** 独立窗口打开时的字符列数 */
	readonly columns: number;
	/** 独立窗口打开时的字符行数 */
	readonly rows: number;
}

export const DEFAULT_TERMINAL_WINDOW_SIZE: ITerminalWindowSize = Object.freeze({ columns: 80, rows: 23 });

/**
 * 验证尺寸可作为 Windows Terminal 字符网格参数
 * @param value 列数或行数
 */
function isWindowDimension(value: number): boolean {
	return Number.isInteger(value) && value >= 1 && value <= MAX_TERMINAL_WINDOW_DIMENSION;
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

/** 使用同一份用户设置保存 Windows 独立窗口的尺寸 */
export class TerminalWindowSettings {
	private readonly path: string;

	/**
	 * 启动器和终端界面通过同一路径读取窗口尺寸
	 * @param path 测试可覆盖的用户设置路径
	 */
	public constructor(path: string = userSettingsPath()) {
		this.path = path;
	}

	/** 读取下次开窗的尺寸，配置不可用时回退默认值 */
	public async read(): Promise<ITerminalWindowSize> {
		const config: ISettingsFile<TUserSettings> = await readUserSettings(this.path);
		return config.data?.window ?? DEFAULT_TERMINAL_WINDOW_SIZE;
	}

	/**
	 * 保存窗口尺寸，保留原有模型和用户偏好
	 * @param size 用户确认保存的字符网格尺寸
	 */
	public async save(size: ITerminalWindowSize): Promise<void> {
		const { columns, rows }: ITerminalWindowSize = size;
		if (!isWindowDimension(columns) || !isWindowDimension(rows)) {
			throw new RangeError("独立窗口尺寸超出有效范围。");
		}

		/**
		 * 更新窗口设置
		 * @param settings 最新的用户设置
		 */
		function setWindow(settings: TUserSettings): void {
			settings.window = { columns, rows };
		}

		await updateUserSettings(this.path, setWindow);
	}

	/** 移除自定义窗口尺寸，保留其他字段 */
	public async reset(): Promise<void> {
		/**
		 * 清除窗口设置，使后续启动使用版本默认值
		 * @param settings 最新的用户设置
		 */
		function resetWindow(settings: TUserSettings): void {
			delete settings.window;
		}

		await updateUserSettings(this.path, resetWindow);
	}
}
