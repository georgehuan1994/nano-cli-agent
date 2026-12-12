import { basename, sep } from "node:path";

import {
	BoxRenderable, type RenderContext, ScrollBoxRenderable, TextareaRenderable, TextAttributes, TextRenderable,
	type WidthMethod,
} from "@opentui/core";

import { type INavigationRow, TerminalNavigationRows } from "./terminalNavigation.js";
import { displayDirectory } from "./terminalPanels.js";
import type { ISettingsScreen } from "./terminalSettings.js";
import { safeTerminalText } from "./terminalText.js";
import type { ITerminalTheme } from "./terminalTheme.js";
import { shortenTerminalPath } from "./terminalWelcome.js";

export interface ITerminalChoice {
	/** 绑定可见内容及其对应的用户决定 */
	readonly id: string;
	/** 描述当前需要处理的事项 */
	readonly title: string;
	/** 可分页滚动的说明或计划正文 */
	readonly text?: string;
	/** 可用按键选择的操作，顺序与控制器保持一致 */
	readonly options: readonly string[];
	/** 最近项目面板当前已打开的执行根，列表选项保留各自的绝对路径 */
	readonly projectRoot?: string;
	/** 选中此项后显示编辑器，提交原始回答 */
	readonly freeTextIndex?: number;
	/** 未输入内容时显示的编辑器提示 */
	readonly freeTextPlaceholder?: string;
	/** 设置和模型选择的交互页面，使用独占终端的渲染器 */
	readonly menu?: ISettingsScreen;
}

/**
 * 长路径首尾缩写冲突时，从第一个不同的目录开始显示，保留真实路径供确认
 * @param paths 全部项目的执行根，包含屏幕以外的同名项
 * @param columns 路径可用的终端列数
 * @param widthMethod 当前终端的 Unicode 宽度算法
 */
function projectPaths(paths: readonly string[], columns: number, widthMethod: WidthMethod): string[] {
	const labels: string[] = [];
	const groups: Map<string, number[]> = new Map();
	for (const [index, path] of paths.entries()) {
		const label: string = shortenTerminalPath(displayDirectory(path), columns, widthMethod);
		labels.push(label);
		const group: number[] = groups.get(label) ?? [];
		group.push(index);
		groups.set(label, group);
	}

	for (const group of groups.values()) {
		if (group.length < 2) {
			continue;
		}

		const first: string[] = (paths[group[0] ?? 0] ?? "").split(sep);
		let common: number = first.length;
		for (const index of group) {
			const parts: string[] = (paths[index] ?? "").split(sep);
			let depth: number = 0;
			while (depth < common && parts[depth] === first[depth]) {
				depth++;
			}

			common = depth;
		}

		for (const index of group) {
			const path: string = (paths[index] ?? "").split(sep).slice(common).join(sep);
			labels[index] = shortenTerminalPath(`…${sep}${safeTerminalText(path)}`, columns, widthMethod);
		}
	}

	return labels;
}

/** 供规划、模型选择和本地诊断共用的键盘面板 */
export class TerminalChoicePanel {
	/** 显示在对话输入区域上方 */
	public readonly view: BoxRenderable;
	private readonly title: TextRenderable;
	private readonly preview: ScrollBoxRenderable;
	private readonly body: TextRenderable;
	private readonly choices: TextRenderable;
	private readonly projects: TerminalNavigationRows;
	private readonly chooseProject: (id: string, index: number) => void;
	private projectSize: number = 1;
	private columns: number = 0;
	private paths: readonly string[] = [];
	private readonly editor: TextareaRenderable;
	private readonly hint: TextRenderable;
	private choice: ITerminalChoice | undefined;
	private index: number = 0;
	private pageSize: number = 3;

	/**
	 * 创建可翻页的选择列表与就地自由文本输入
	 * @param context 当前终端渲染上下文
	 * @param theme 当前终端色板
	 * @param chooseProject 复核已绘制的面板编号后选择对应项目
	 */
	public constructor(context: RenderContext, theme: ITerminalTheme,
		chooseProject: (id: string, index: number) => void) {
		this.chooseProject = chooseProject;
		this.projects = new TerminalNavigationRows(context, theme, this.activateProject.bind(this), this.move.bind(this));
		this.view = new BoxRenderable(context, {
			id: "session-choice", width: "100%", flexDirection: "column", flexShrink: 0, visible: false,
		});
		this.title = new TextRenderable(context, {
			height: 1, flexShrink: 0, fg: theme.text, attributes: TextAttributes.BOLD, truncate: true,
		});
		this.preview = new ScrollBoxRenderable(context, {
			width: "100%", flexShrink: 0, scrollbarOptions: { visible: false },
		});
		this.body = new TextRenderable(context, { width: "100%", wrapMode: "word", fg: theme.text });
		this.preview.add(this.body);
		this.choices = new TextRenderable(context, { width: "100%", wrapMode: "none", fg: theme.text });
		this.editor = new TextareaRenderable(context, {
			width: "100%", height: 2, flexShrink: 0, visible: false, wrapMode: "word",
			backgroundColor: theme.composer, focusedBackgroundColor: theme.composer,
			textColor: theme.composerText, placeholderColor: theme.composerHint, placeholder: "输入回答",
		});
		this.hint = new TextRenderable(context, { width: "100%", height: 1, fg: theme.muted, truncate: true });
		this.view.add(this.title);
		this.view.add(this.preview);
		this.view.add(this.choices);
		this.view.add(this.projects.view);
		this.view.add(this.editor);
		this.view.add(this.hint);
	}

	/** 获取当前画面绑定的操作编号 */
	public get id(): string | undefined {
		return this.choice?.id;
	}

	/** 获取用户当前选中的操作 */
	public get selected(): number {
		return this.index;
	}

	/** 判断普通按键是否应交给就地编辑器 */
	public get editing(): boolean {
		return this.editor.visible;
	}

	/** 获取用户编辑的原始回答 */
	public get answer(): string {
		return this.editor.plainText;
	}

	/**
	 * 重排可见列表与正文，使长计划在窄屏也可以翻页
	 * @param rows 可分给面板的终端行数
	 * @param columns 项目路径布局可用的列数
	 */
	public resize(rows: number, columns: number): void {
		const projectSize: number = this.projects.capacity(rows - 2);
		if (this.columns !== columns) {
			this.paths = [];
		} else if (this.choice?.projectRoot !== undefined && this.projectSize === projectSize) {
			return;
		}

		this.columns = columns;
		this.projectSize = projectSize;
		this.pageSize = Math.max(1, Math.min(5, rows - 6));
		this.preview.height = Math.max(1, Math.min(12, rows - 2 - this.pageSize));
		this.draw();
	}

	/**
	 * 显示当前操作，仅在切换编号时重置选择和编辑状态
	 * @param choice 控制器提供的最新面板
	 * @param suspended 临时审批覆盖项目导航时保留原候选
	 */
	public show(choice: ITerminalChoice | undefined, suspended: boolean = false): void {
		const hidden: boolean = !this.view.visible;
		this.view.visible = choice !== undefined;
		if (suspended && this.choice?.projectRoot !== undefined) {
			this.projects.cancel();
			return;
		}

		if (choice?.id === this.choice?.id) {
			if (choice?.projectRoot !== undefined && this.choice !== undefined &&
				(hidden || choice.options !== this.choice.options || choice.projectRoot !== this.choice.projectRoot)) {
				const target: string | undefined = this.choice.options[this.index];
				// 重排时按执行根找回候选，移除后必须先显式移动才能再次确认
				this.index = target === undefined ? -1 : choice.options.indexOf(target);
				this.choice = choice;
				this.paths = [];
				this.draw();
			}

			return;
		}

		this.closeEditor();
		this.projects.cancel();
		this.paths = [];
		this.choice = choice;
		this.index = 0;
		this.editor.setText("");
		this.editor.placeholder = choice?.freeTextPlaceholder ?? "输入回答";
		this.title.content = safeTerminalText(choice?.title ?? "");
		this.body.content = safeTerminalText(choice?.text ?? "");
		this.preview.visible = choice?.text !== undefined;
		this.preview.scrollTo(0);
		this.draw();
	}

	/**
	 * 移至上一项或下一项
	 * @param direction 相对于当前项的偏移方向
	 */
	public move(direction: number): void {
		const count: number = this.choice?.options.length ?? 0;
		this.index = Math.max(0, Math.min(count - 1, this.index + direction));
		this.draw();
	}

	/**
	 * 分页查看计划、问题或诊断的正文
	 * @param direction 朝正文开头或末尾移动一页
	 */
	public scroll(direction: number): void {
		if (this.choice?.projectRoot !== undefined) {
			this.move(direction * this.projectSize);
			return;
		}

		this.preview.scrollBy(direction, "viewport");
	}

	/** 当用户选中自由输入项时，将焦点交给本卡片的编辑器 */
	public startEditor(): boolean {
		if (this.choice?.freeTextIndex !== this.index || this.editing) {
			return false;
		}

		this.editor.visible = true;
		this.editor.focus();
		this.draw();
		return true;
	}

	/** 返回当前卡片的选项，保留尚未交出的回答 */
	public closeEditor(): void {
		this.editor.blur();
		this.editor.visible = false;
		this.draw();
	}

	/**
	 * 在当前面板按原始执行根反查位置，不使用屏幕行号做选择
	 * @param root 点击的执行根
	 */
	private activateProject(root: string): void {
		if (!this.view.visible || this.choice?.projectRoot === undefined) {
			return;
		}

		const index: number = this.choice.options.indexOf(root);
		if (index >= 0) {
			this.chooseProject(this.choice.id, index);
		}
	}

	/**
	 * 绘制两行项目导航，窗口外的同名路径也参与消歧
	 * @param choice 含当前执行根的最近项目快照
	 */
	private drawProjects(choice: ITerminalChoice): void {
		if (this.paths.length === 0) {
			this.paths = projectPaths(choice.options, Math.max(1, this.columns - 2), this.view.ctx.widthMethod);
		}

		const first: number = Math.max(0, this.index - this.projectSize + 1);
		const visible: INavigationRow[] = [];
		for (const [slot, root] of choice.options.slice(first, first + this.projectSize).entries()) {
			const name: string = basename(root);
			visible.push({
				id: root, current: root === choice.projectRoot, selected: first + slot === this.index,
				title: safeTerminalText(name === "" ? root : name).replace(/\s+/gu, " "),
				detail: this.paths[first + slot] ?? "",
			});
		}

		this.projects.show(visible);
		this.hint.content = this.index < 0 ? "项目已移出列表 · ↑/↓ 重新选择 · Esc 返回"
			: "↑/↓ 选择 · Enter 打开会话列表 · Esc 返回";
	}

	/** 更新列表的可见区和键盘提示 */
	private draw(): void {
		this.projects.view.visible = this.choice?.projectRoot !== undefined;
		this.choices.visible = !this.projects.view.visible;
		if (this.choice?.projectRoot !== undefined) {
			this.drawProjects(this.choice);
			return;
		}

		const options: readonly string[] = this.choice?.options ?? [];
		const first: number = Math.max(0, this.index - this.pageSize + 1);
		const rows: string[] = [];
		for (const [offset, option] of options.slice(first, first + this.pageSize).entries()) {
			rows.push(`${first + offset === this.index ? "› " : "  "}${safeTerminalText(option).replace(/\s+/gu, " ")}`);
		}

		this.choices.content = rows.join("\n");
		this.hint.content = this.editing ? "Enter 确认 · Esc 返回选项" : "↑/↓ 选择 · PgUp/PgDn 正文 · Enter · Esc";
	}
}
