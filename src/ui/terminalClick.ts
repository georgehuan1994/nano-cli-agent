import type { MouseEvent, Renderable } from "@opentui/core";

/**
 * 只在同一目标按下并松开左键后激活，拖选文字和列表换行都不能触发操作
 * @param activate 通过点击确认的本地操作
 * @param identity 复用组件当前承载的记录
 */
export function terminalClick(
	activate: (event: MouseEvent) => void, identity?: (event: MouseEvent) => unknown,
): (event: MouseEvent) => void {
	let pressed: Renderable | undefined;
	let record: unknown;
	let x: number = 0;
	let y: number = 0;
	/**
	 * 鼠标离开或拖动后撤销按压，不影响滚轮向父视图传播
	 * @param event 渲染器派发给此组件的鼠标事件
	 */
	function handle(event: MouseEvent): void {
		if (event.type === "down") {
			pressed = event.button === 0 ? event.target ?? undefined : undefined;
			record = identity?.(event);
			x = event.x;
			y = event.y;
		} else if (event.type === "up") {
			// OpenTUI 会给可选中文本的一次普通点击也设置 isDragging，改用实际拖动事件和松开坐标
			const valid: boolean = pressed !== undefined && pressed === event.target && pressed.visible &&
				event.button === 0 && x === event.x && y === event.y && record === identity?.(event);
			pressed = undefined;
			if (valid) {
				activate(event);
			}
		} else if (event.type !== "move" && event.type !== "over" && (event.type !== "out" || event.target === pressed)) {
			// 同一 Markdown 文档的上一段可能在新段落的 down 之后才收到 out
			pressed = undefined;
		}
	}

	return handle;
}
