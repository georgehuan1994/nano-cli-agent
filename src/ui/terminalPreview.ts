import { resolve } from "node:path";

import { BoxRenderable, type RenderContext, TextRenderable } from "@opentui/core";

import type { IFilePreview } from "../agent/sessions/filePreview.js";
import type { ISessionWorkspace } from "../agent/sessions/workspace.js";
import type { TerminalController } from "./controller.js";
import { FileActionFeedback } from "./reviewEditor.js";
import { TerminalFileReader } from "./terminalFileReader.js";
import type { ITerminalTheme } from "./terminalTheme.js";

interface IPreviewActions {
	/** 返回原对话或工作树选中行 */
	readonly close: () => void;
	/** 通过会话的只读执行边界取回文件 */
	readonly read: TerminalController["readFilePreview"];
	/** 使用核验后的绝对路径调用现有编辑器与剪贴板入口 */
	readonly file: (action: "open" | "copy", root: string, path: string) => Promise<string>;
}

/** 将一次阅读中的文件列表、请求及异步回执绑定到同一面板 */
export class TerminalPreview {
	public readonly view: BoxRenderable;
	private readonly navigation: TextRenderable;
	private readonly actions: IPreviewActions;
	private readonly theme: ITerminalTheme;
	private paths: readonly string[] = [];
	private index: number = 0;
	private workspace: ISessionWorkspace | undefined;
	private request: AbortController | undefined;
	private readonly feedback: FileActionFeedback = new FileActionFeedback();
	private reader: TerminalFileReader | undefined;

	/**
	 * 建立可随审批挂起的阅读面板，首次打开文件时再创建正文
	 * @param context 当前终端的绘制上下文
	 * @param theme 当前终端色板
	 * @param actions 会话读取及显式的宿主操作
	 */
	public constructor(context: RenderContext, theme: ITerminalTheme, actions: IPreviewActions) {
		this.actions = actions;
		this.theme = theme;
		this.view = new BoxRenderable(context, {
			id: "file-preview", height: "100%", flexDirection: "column", visible: false, overflow: "hidden",
		});
		this.navigation = new TextRenderable(context, {
			height: 1, flexShrink: 0, truncate: true, fg: theme.muted, visible: false,
		});
		this.view.add(this.navigation);
	}

	/** 未关闭的阅读器在独占审批期间仍保留状态 */
	public get active(): boolean {
		return this.reader !== undefined;
	}

	/** 只向当前可见的阅读器路由键盘和粘贴 */
	public get focused(): TerminalFileReader | undefined {
		return this.view.visible ? this.reader : undefined;
	}

	/**
	 * 固定本次打开时的候选顺序，流式消息不能改变下一次按键的目标
	 * @param paths 用户点击的目标或按最新消息优先排列的对话链接
	 * @param workspace 从工作树进入时保留来源，不能跨分支读取
	 */
	public open(paths: readonly string[], workspace?: ISessionWorkspace): void {
		this.close();
		this.paths = paths;
		this.workspace = workspace;
		this.index = 0;
		this.reader = new TerminalFileReader(this.view.ctx, this.theme, {
			close: this.actions.close, refresh: this.load.bind(this, true), file: this.file.bind(this),
		});
		this.view.add(this.reader.view);
		this.navigation.visible = paths.length > 1;
		this.load(false);
	}

	/** 逐个访问同一批次的其他对话链接 */
	public next(): void {
		if (this.paths.length > 1) {
			this.index = (this.index + 1) % this.paths.length;
			this.load(false);
		}
	}

	/**
	 * 调整布局时只改变可视区域，避免重复读取文件
	 * @param width 右栏或独占面板的可用宽度
	 * @param height 当前终端的可用高度
	 * @param allowed 当前输入层是否允许展示阅读器
	 */
	public update(width: number, height: number, allowed: boolean): void {
		this.view.visible = allowed && this.active;
		this.view.width = width;
		this.reader?.update(width, Math.max(1, height - Number(this.navigation.visible)), this.view.visible);
	}

	/** 先废弃请求再释放组件，取消后返回的错误也不能显示在新面板 */
	public close(): void {
		this.request?.abort();
		this.request = undefined;
		this.feedback.clear();
		this.view.visible = false;
		this.reader?.view.destroyRecursively();
		this.reader = undefined;
		this.workspace = undefined;
		this.paths = [];
	}

	/**
	 * 每次切换路径或刷新都产生独立的请求身份
	 * @param refresh 是否在刷新同一文件时保留阅读位置
	 */
	private load(refresh: boolean): void {
		const path: string | undefined = this.paths[this.index];
		if (path === undefined || this.reader === undefined) {
			return;
		}

		this.request?.abort();
		this.feedback.clear();
		const request: AbortController = new AbortController();
		this.request = request;
		this.navigation.content = `对话链接 ${String(this.index + 1)}/${String(this.paths.length)} · F4 下一个`;
		this.reader.loading(path, refresh);
		void this.read(path, request);
	}

	/**
	 * 仅将仍属于当前请求的结果交给阅读器
	 * @param path 本次选中的文件
	 * @param request 绑定到该路径及请求序号的唯一句柄
	 */
	private async read(path: string, request: AbortController): Promise<void> {
		try {
			const file: IFilePreview = await this.actions.read(path, request.signal, this.workspace);
			if (request === this.request) {
				this.reader?.show(file);
			}
		} catch (error) {
			if (request === this.request) {
				this.reader?.fail(error instanceof Error ? error.message : "读取文件失败");
			}
		}
	}

	/**
	 * 将宿主操作回执绑定到发起时的阅读目标
	 * @param action 当前用户显式请求的操作
	 * @param root 文件通过检查时使用的根目录
	 * @param path 正文对应的项目相对路径
	 */
	private file(action: "open" | "copy", root: string, path: string): void {
		if (this.reader !== undefined) {
			const result: Promise<string> = this.actions.file(action, root, resolve(root, path));
			void this.feedback.show(result, this.reader.report.bind(this.reader));
		}
	}
}
