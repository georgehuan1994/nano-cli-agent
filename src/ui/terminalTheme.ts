// 主题规则移植自 OpenAI Codex CLI 的 style.rs、style/contrast.rs 与 color.rs，使用 OpenTUI 颜色类型
// 上游许可、版权及源码版本见 licenses/codex
import { ansi256IndexToRgb, type CliRenderer, RGBA, type TerminalColors, TextAttributes } from "@opentui/core";

type TRgb = readonly [number, number, number];
type TColorLevel = "rgb" | "ansi256" | "ansi16" | "unknown";
type TPalette = Pick<TerminalColors, "defaultBackground" | "defaultForeground">;

export interface ICodeTheme {
	/** 代码行实际铺设的底色 */
	readonly background: RGBA;
	/** 普通代码和标识符 */
	readonly text: RGBA;
	/** 定位源文件的行号 */
	readonly lineNumber: RGBA;
	/** 行首新增或删除标记 */
	readonly sign: RGBA;
	/** 语言关键字 */
	readonly keyword: RGBA;
	/** 字符串字面量 */
	readonly string: RGBA;
	/** 数值字面量 */
	readonly number: RGBA;
	/** 与代码区分的注释 */
	readonly comment: RGBA;
	/** 函数与方法 */
	readonly method: RGBA;
	/** 类型与类名 */
	readonly type: RGBA;
	/** 运算符和语法分隔符 */
	readonly operator: RGBA;
}

export interface ITerminalTheme {
	/** 由宿主终端拥有的画布颜色 */
	readonly background: RGBA;
	/** 由宿主终端拥有的正文颜色 */
	readonly text: RGBA;
	/** 根据实际画布计算的次要文字 */
	readonly muted: RGBA;
	/** 由终端主题计算的强调色 */
	readonly accent: RGBA;
	/** 宽屏欢迎字标的填充色，无颜色时使用终端正文色 */
	readonly welcomeFill: RGBA;
	/** 编辑输入的底色 */
	readonly composer: RGBA;
	/** 在编辑区实际底色上可阅读的输入 */
	readonly composerText: RGBA;
	/** 输入获焦时行首的提示符 */
	readonly composerMarker: RGBA;
	/** 空稿中的输入操作提示 */
	readonly composerHint: RGBA;
	/** 保留失焦区域的位置 */
	readonly quiet: RGBA;
	/** 失焦区域内仍可辨认的文字 */
	readonly quietText: RGBA;
	/** Markdown 标题和表头 */
	readonly heading: RGBA;
	/** Markdown 粗体强调 */
	readonly strong: RGBA;
	/** 内联代码和路径 */
	readonly code: RGBA;
	/** 可定位的链接 */
	readonly link: RGBA;
	/** 列表标记 */
	readonly bullet: RGBA;
	/** 无可探测底色时的输入框分隔线 */
	readonly composerRule: RGBA | undefined;
	/** 已提交输入的底色 */
	readonly prompt: RGBA;
	/** 已提交输入的正文颜色 */
	readonly promptText: RGBA;
	/** 快捷键面板底色 */
	readonly shortcuts: RGBA;
	/** 选中列表项的前景 */
	readonly selectionText: RGBA;
	/** 选中列表项的背景 */
	readonly selection: RGBA;
	/** 选中列表项的终端修饰 */
	readonly selectionAttributes: number;
	/** 执行失败的状态颜色 */
	readonly error: RGBA;
	/** 实际差异中新增行的语义色，无颜色时仍保留文本加号 */
	readonly addition: RGBA;
	/** 路径和计数中的删除色，独立于失败状态 */
	readonly deletion: RGBA;
	/** 各行按实际色带校正后的代码和定位文字 */
	readonly diff: Readonly<Record<"add" | "delete" | "context", ICodeTheme>>;
}

const black: TRgb = [0, 0, 0];
const white: TRgb = [255, 255, 255];
const blue100: TRgb = [164, 205, 251];
const blue200: TRgb = [99, 168, 248];
const welcomeBlue: TRgb = [100, 163, 197];

/**
 * 使用上游的亮度阈值判断宿主主题
 * @param color 宿主背景的 RGB 分量
 */
function isLight([r, g, b]: TRgb): boolean {
	return 0.299 * r + 0.587 * g + 0.114 * b > 128;
}

/**
 * 按指定权重将上层颜色混合到实测背景
 * @param fg 上层颜色
 * @param bg 背景颜色
 * @param alpha 上层颜色的权重
 */
function blend(fg: TRgb, bg: TRgb, alpha: number): TRgb {
	/**
	 * 混合单个通道并向零截断
	 * @param index RGB 通道位置
	 */
	function channel(index: 0 | 1 | 2): number {
		return Math.trunc(fg[index] * alpha + bg[index] * (1 - alpha));
	}

	return [channel(0), channel(1), channel(2)];
}

/**
 * 将八位 sRGB 通道转换为线性光强
 * @param channel 八位通道值
 */
function linear(channel: number): number {
	const value: number = channel / 255;
	return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

/**
 * 计算基于线性 sRGB 的相对亮度
 * @param color 要测量的 RGB 颜色
 */
function luminance([r, g, b]: TRgb): number {
	return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/**
 * 比较前景与背景的相对亮度
 * @param first 第一种颜色
 * @param second 第二种颜色
 */
function ratio(first: TRgb, second: TRgb): number {
	const a: number = luminance(first);
	const b: number = luminance(second);
	return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/**
 * 保留尽可能多的目标色，同时满足上游的 4.5:1 对比度
 * @param preferred 首选文字颜色
 * @param bg 实际绘制的底色
 */
function readable(preferred: TRgb, bg: TRgb): RGBA {
	const endpoint: TRgb = ratio(black, bg) >= ratio(white, bg) ? black : white;
	for (let step: number = 0; step < 255; step++) {
		const candidate: TRgb = step === 0 ? preferred : blend(endpoint, preferred, step / 255);
		if (ratio(candidate, bg) >= 4.5) {
			return RGBA.fromInts(...candidate);
		}
	}

	return RGBA.fromInts(...endpoint);
}

/**
 * 从固定的 256 色立方体和灰阶中找近似色，避开用户可改的前 16 项
 * @param preferred 要保留的目标颜色
 * @param bg 前景色实际覆盖的底色，背景自身量化时省略
 */
function indexed(preferred: TRgb, bg?: TRgb): RGBA {
	let best: number = 16;
	let nearest: number = Infinity;
	for (let index: number = 16; index < 256; index++) {
		const candidate: TRgb = ansi256IndexToRgb(index);
		const distance: number = (preferred[0] - candidate[0]) ** 2 + (preferred[1] - candidate[1]) ** 2 +
			(preferred[2] - candidate[2]) ** 2;
		if (distance < nearest && (bg === undefined || ratio(candidate, bg) >= 4.5)) {
			nearest = distance;
			best = index;
		}
	}

	return RGBA.fromIndex(best);
}

/**
 * 读取将要提交给终端的颜色，包括量化后的色板快照
 * @param color 终端颜色
 */
function rgb(color: RGBA): TRgb {
	const [r, g, b]: ReturnType<RGBA["toInts"]> = color.toInts();
	return [r, g, b];
}

/**
 * 将终端返回的颜色转换为 RGB 分量
 * @param color OSC 查询返回的颜色，可为空
 */
function sample(color: string | undefined): TRgb | undefined {
	if (color === undefined) {
		return undefined;
	}

	return rgb(RGBA.fromHex(color));
}

type TInk = (dark: TRgb, light: TRgb, surface?: RGBA) => RGBA;

/**
 * 对同一语法角色在不同底色上重新校色，保证定位符号不会被增删色带吃掉
 * @param background 代码行最终底色
 * @param kind 行首符号含义
 * @param ink 受终端颜色能力约束的前景选择器
 */
function codeTheme(background: RGBA, kind: "add" | "delete" | "context", ink: TInk): ICodeTheme {
	const lineNumber: RGBA = ink([150, 159, 179], [91, 94, 112], background);
	return {
		background, lineNumber,
		text: ink([205, 214, 244], [76, 79, 105], background),
		sign: kind === "add" ? ink([80, 196, 124], [18, 113, 60], background)
			: kind === "delete" ? ink([255, 127, 135], [181, 31, 59], background) : lineNumber,
		keyword: ink([203, 166, 247], [136, 57, 239], background),
		string: ink([166, 227, 161], [64, 160, 43], background),
		number: ink([250, 179, 135], [254, 100, 11], background),
		comment: ink([147, 153, 178], [108, 111, 133], background),
		method: ink([137, 180, 250], [30, 102, 245], background),
		type: ink([249, 226, 175], [223, 142, 29], background),
		operator: ink([137, 220, 235], [4, 165, 229], background),
	};
}

/**
 * 按 Codex CLI 的宿主色板规则生成会话主题
 * @param palette 终端返回的默认前景和背景
 * @param level 终端可用的颜色级别
 */
export function terminalTheme(palette?: TPalette, level: TColorLevel = "rgb"): ITerminalTheme {
	const background: RGBA = RGBA.defaultBackground(palette?.defaultBackground ?? undefined);
	const hostText: RGBA = RGBA.defaultForeground(palette?.defaultForeground ?? undefined);
	const bg: TRgb | undefined = sample(palette?.defaultBackground ?? undefined);
	const fg: TRgb | undefined = sample(palette?.defaultForeground ?? undefined);
	const light: boolean = bg !== undefined && isLight(bg);
	const shade: TRgb = light ? black : white;
	const rich: boolean = level === "rgb" || level === "ansi256";
	const colored: boolean = rich && bg !== undefined;
	/**
	 * 保留已达标的宿主前景，其余前景按实际底色修正
	 * @param preferred 首选文字颜色
	 * @param surface 即将绘制的区域
	 */
	function contrast(preferred: TRgb, surface: RGBA): RGBA {
		const base: TRgb = rgb(surface);
		const inkColor: RGBA = readable(preferred, base);
		// 先在原色相附近找到可读值，再量化并复查，避免低对比灰色正文偏向饱和色
		return level === "ansi256" ? indexed(rgb(inkColor), base) : inkColor;
	}

	/**
	 * 按终端能力生成背景色，低色模式按原终端底色绘制
	 * @param value 目标底色
	 */
	function fill(value: TRgb): RGBA {
		return !colored ? background : level === "ansi256" ? indexed(value) : RGBA.fromInts(...value);
	}

	/**
	 * 只在可校准的背景上设置语义色
	 * @param dark 深色画布首选色
	 * @param pale 浅色画布首选色
	 * @param surface 本次文字在终端覆盖的颜色
	 */
	function ink(dark: TRgb, pale: TRgb, surface: RGBA = background): RGBA {
		return colored ? contrast(light ? pale : dark, surface) : hostText;
	}

	/**
	 * 对编辑区与提问色块单独检查宿主文字，保留默认前景意图
	 * @param surface 最终背景
	 */
	function body(surface: RGBA): RGBA {
		if (!colored || (fg !== undefined && ratio(fg, rgb(surface)) >= 4.5)) {
			return hostText;
		}

		return contrast(fg ?? shade, surface);
	}

	const canvas: TRgb = bg ?? black;
	const preferred: RGBA = fill(light ? blue100 : blue200);
	const alternate: RGBA = fill(light ? blue200 : blue100);
	const selection: RGBA = ratio(rgb(preferred), canvas) < 1.25 &&
		ratio(rgb(alternate), canvas) > ratio(rgb(preferred), canvas) ? alternate : preferred;
	const composer: RGBA = fill(blend(shade, canvas, light ? 0.04 : 0.12));
	const prompt: RGBA = !rich || bg !== undefined ? fill(blend(shade, canvas, light ? 0.02 : 0.16))
		: level === "ansi256" ? RGBA.fromIndex(238) : RGBA.fromInts(68, 68, 68);
	const quiet: RGBA = fill(blend(rgb(composer), canvas, 0.4));
	const text: RGBA = body(background);
	return {
		background, text, composer, prompt, quiet, selection,
		muted: colored && fg !== undefined ? contrast(blend(fg, canvas, 0.6), background) : text,
		accent: ink(blue200, [28, 100, 200]),
		welcomeFill: ink(welcomeBlue, welcomeBlue),
		composerText: body(composer),
		composerMarker: ink([203, 166, 247], [136, 57, 239], composer),
		composerHint: ink([152, 152, 152], [96, 96, 96], composer),
		quietText: ink([138, 138, 138], [102, 102, 102], quiet),
		composerRule: bg === undefined && rich ? level === "ansi256" ? RGBA.fromIndex(244)
			: RGBA.fromInts(128, 128, 128) : undefined,
		promptText: !rich || bg !== undefined ? body(prompt)
			: level === "ansi256" ? RGBA.fromIndex(255) : RGBA.fromInts(238, 238, 238),
		shortcuts: fill(blend(shade, canvas, 0.052)),
		selectionText: colored ? contrast([0, 0, 46], selection) : text,
		selectionAttributes: TextAttributes.BOLD | (colored ? 0 : TextAttributes.INVERSE),
		error: ink([255, 122, 90], [168, 38, 3]),
		addition: ink([80, 196, 124], [18, 113, 60]),
		deletion: ink([255, 127, 135], [181, 31, 59]),
		heading: ink([249, 226, 175], [166, 97, 0]),
		strong: ink([243, 139, 168], [210, 15, 57]),
		code: ink([166, 227, 161], [42, 122, 36]),
		link: ink([137, 180, 250], [30, 102, 245]),
		bullet: ink([148, 226, 213], [23, 122, 118]),
		diff: {
			add: codeTheme(fill(light ? [218, 251, 225] : [33, 58, 43]), "add", ink),
			delete: codeTheme(fill(light ? [255, 235, 233] : [74, 34, 29]), "delete", ink),
			context: codeTheme(background, "context", ink),
		},
	};
}

/**
 * 启动时探测真实终端色板，查询不可用时沿用终端默认样式
 * @param renderer 已安装终端输入与 OSC 响应的渲染器
 */
export async function readTerminalTheme(renderer: CliRenderer): Promise<ITerminalTheme> {
	if (Object.hasOwn(process.env, "NO_COLOR") || process.env["TERM"] === "dumb") {
		return terminalTheme(undefined, "unknown");
	}

	try {
		const palette: TerminalColors = await renderer.getPalette({ size: 16, timeout: 180 });
		const capabilities: CliRenderer["capabilities"] = renderer.capabilities;
		const level: TColorLevel = capabilities?.rgb === true ? "rgb" : capabilities?.ansi256 === true
			? "ansi256" : "ansi16";
		return terminalTheme(palette, level);
	} catch {
		return terminalTheme(undefined, "unknown");
	}
}
