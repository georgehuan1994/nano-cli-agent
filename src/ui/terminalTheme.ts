// 主题规则移植自 OpenAI Codex CLI 的 style.rs、style/contrast.rs 与 color.rs，使用 OpenTUI 颜色类型
// 上游许可、版权及源码版本见 licenses/codex
import { type CliRenderer, RGBA, type TerminalColors, TextAttributes } from "@opentui/core";

type TRgb = readonly [number, number, number];
type TColorLevel = "rgb" | "ansi256" | "ansi16" | "unknown";
type TPalette = Pick<TerminalColors, "defaultBackground" | "defaultForeground">;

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
 * 将终端返回的颜色转换为 RGB 分量
 * @param color OSC 查询返回的颜色，可为空
 */
function sample(color: string | undefined): TRgb | undefined {
	if (color === undefined) {
		return undefined;
	}

	const [r, g, b]: ReturnType<RGBA["toInts"]> = RGBA.fromHex(color).toInts();
	return [r, g, b];
}

/**
 * 按 Codex CLI 的宿主色板规则生成会话主题
 * @param palette 终端返回的默认前景和背景
 * @param level 终端可用的颜色级别
 */
export function terminalTheme(palette?: TPalette, level: TColorLevel = "rgb"): ITerminalTheme {
	const background: RGBA = RGBA.defaultBackground(palette?.defaultBackground ?? undefined);
	const text: RGBA = RGBA.defaultForeground(palette?.defaultForeground ?? undefined);
	const bg: TRgb | undefined = sample(palette?.defaultBackground ?? undefined);
	const fg: TRgb | undefined = sample(palette?.defaultForeground ?? undefined);
	const light: boolean = bg !== undefined && isLight(bg);
	const shade: TRgb = light ? black : white;
	const rich: boolean = level === "rgb" || level === "ansi256";
	const preferred: TRgb = light ? blue100 : blue200;
	const alternate: TRgb = light ? blue200 : blue100;
	const fill: TRgb = bg !== undefined && ratio(preferred, bg) < 1.25 && ratio(alternate, bg) > ratio(preferred, bg)
		? alternate : preferred;
	const hasSelection: boolean = rich && bg !== undefined;
	return {
		background, text,
		muted: bg !== undefined && fg !== undefined && rich ? readable(blend(fg, bg, 0.6), bg) : text,
		accent: !rich ? text : bg === undefined ? RGBA.fromInts(...blue200)
			: readable(light ? [28, 100, 200] : blue200, bg),
		welcomeFill: rich ? RGBA.fromInts(...welcomeBlue) : text,
		composer: bg === undefined || !rich ? background : RGBA.fromInts(...blend(shade, bg, light ? 0.04 : 0.12)),
		composerRule: bg === undefined && rich ? RGBA.fromInts(128, 128, 128) : undefined,
		prompt: !rich ? background : bg !== undefined ? RGBA.fromInts(...blend(shade, bg, light ? 0.02 : 0.16))
			: level === "ansi256" ? RGBA.fromIndex(238) : RGBA.fromInts(68, 68, 68),
		promptText: !rich || bg !== undefined ? text
			: level === "ansi256" ? RGBA.fromIndex(255) : RGBA.fromInts(238, 238, 238),
		shortcuts: bg === undefined || !rich ? background : RGBA.fromInts(...blend(shade, bg, 0.052)),
		selection: hasSelection ? RGBA.fromInts(...fill) : background,
		selectionText: hasSelection ? readable([0, 0, 46], fill) : text,
		selectionAttributes: TextAttributes.BOLD | (hasSelection ? 0 : TextAttributes.INVERSE),
		error: level === "unknown" ? text : RGBA.fromIndex(1),
		addition: level === "unknown" ? text : !rich || bg === undefined ? RGBA.fromIndex(2)
			: readable(light ? [18, 113, 60] : [80, 196, 124], bg),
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
