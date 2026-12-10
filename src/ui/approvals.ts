import { randomUUID } from "node:crypto";

import type { IHostApproval, THostApprover } from "../agent/execution/session.js";

export type TApprovalDecision = Awaited<ReturnType<THostApprover>>;

export interface IApprovalView {
	/** 只允许当前画面对应的按键结算此请求 */
	readonly id: string;
	/** 与当前工具调用绑定的不可变宿主请求 */
	readonly request: IHostApproval;
	/** 完整操作经过控制字符转义后的显示文本 */
	readonly text: string;
}

interface IPendingApproval {
	/** 审批画面 */
	readonly view: IApprovalView;
	/** 轮次与宿主授权的有效期 */
	readonly signal: AbortSignal;
	/** 撤销或取消时清除当前审批的监听器 */
	readonly abort: () => void;
	/** 将可信用户的决定交回执行会话 */
	readonly resolve: (decision: TApprovalDecision) => void;
}

/**
 * 转义会更改显示方式的控制字符，同时保留操作的所有可辨认内容
 * @param text 原始命令、补丁或元数据
 */
export function displayText(text: string): string {
	let safe: string = "";
	for (const symbol of text) {
		const code: number = symbol.charCodeAt(0);
		const control: boolean = code < 0x20 && code !== 0x09 && code !== 0x0a;
		const bidi: boolean = (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
		safe += control || bidi || (code >= 0x7f && code <= 0x9f)
			? `\\u${code.toString(16).padStart(4, "0")}`
			: symbol;
	}

	return safe;
}

/**
 * 组织完整的审批画面，供用户逐行查看目标与改动
 * @param approval 本次绑定的宿主操作
 * @param workspaceRoot 补丁目标相对的工作区
 */
function approvalText(approval: IHostApproval, workspaceRoot: string): string {
	const { action, reason }: IHostApproval = approval;
	const fields: string[] = ["Environment: local (host)", "", `Reason: ${reason}`, ""];
	switch (action.kind) {
		case "launch": {
			const { request }: typeof action = action;
			fields.push(
				`Directory: ${request.cwd}`, `Description: ${request.description}`, `Input mode: ${request.inputMode}`, "",
			);
			if (request.action.kind === "command") {
				fields.push(`$ ${request.action.command}`);
			} else {
				fields.push(`Source (${request.action.language}):`, request.action.source);
			}

			break;
		}

		case "input":
			fields.push(
				`Directory: ${action.job.cwd}`, `Job: ${action.job.description} (${action.job.sessionId})`,
				`Close stdin: ${action.closeStdin ? "yes" : "no"}`, "Input:", action.chars,
			);
			break;
		case "patch":
			fields.push(`Directory: ${workspaceRoot}`, "Paths:", ...action.paths, "", "Patch:", action.patch);
			break;
	}

	return displayText(fields.join("\n"));
}

/** 独立保存只能由可信界面结算的当前审批 */
export class ApprovalBroker {
	readonly #onChange: () => void;
	readonly #workspaceRoot: string;
	#pending: IPendingApproval | undefined;

	/**
	 * 创建本次对话的审批入口
	 * @param workspaceRoot 补丁目标相对的会话工作区
	 * @param onChange 当前审批状态发生变化时通知界面
	 */
	public constructor(workspaceRoot: string, onChange: () => void) {
		this.#workspaceRoot = workspaceRoot;
		this.#onChange = onChange;
	}

	/** 返回供终端展示的当前审批 */
	public get active(): IApprovalView | undefined {
		return this.#pending?.view;
	}

	/**
	 * 创建新的审批并等待真实用户的决定
	 * @param request 执行会话已经冻结的宿主操作
	 * @param signal 请求仍有效的信号
	 */
	public request(request: IHostApproval, signal: AbortSignal): Promise<TApprovalDecision> {
		if (signal.aborted || this.#pending !== undefined) {
			return Promise.resolve("deny");
		}

		const view: IApprovalView = Object.freeze({
			id: randomUUID(), request, text: approvalText(request, this.#workspaceRoot),
		});
		/**
		 * 注册本次请求，撤销后即使有延迟的按键也不能重新完成它
		 * @param resolve 将结果交给会话检查
		 */
		const present: (resolve: (decision: TApprovalDecision) => void) => void = (
			resolve: (decision: TApprovalDecision) => void,
		): void => {
			/** 权限已失效，由执行会话将中断解释为取消 */
			const abort: () => void = (): void => {
				this.#settle(view.id, "deny");
			};

			this.#pending = { view, signal, abort, resolve };
			signal.addEventListener("abort", abort, { once: true });
			this.#onChange();
		};

		return new Promise<TApprovalDecision>(present);
	}

	/**
	 * 消费用户针对当前画面作出的决定
	 * @param id 按键绑定的审批编号
	 * @param decision 用户从拒绝、仅本次和本会话中选择的结果
	 */
	public decide(id: string, decision: TApprovalDecision): boolean {
		if (this.#pending?.signal.aborted === true) {
			return false;
		}

		return this.#settle(id, decision);
	}

	/**
	 * 只结算匹配的请求，先移除当前状态再允许后续请求显示
	 * @param id 要结算的审批编号
	 * @param decision 用于结算此请求的决定
	 */
	#settle(id: string, decision: TApprovalDecision): boolean {
		const pending: IPendingApproval | undefined = this.#pending;
		if (pending?.view.id !== id) {
			return false;
		}

		this.#pending = undefined;
		pending.signal.removeEventListener("abort", pending.abort);
		pending.resolve(decision);
		this.#onChange();
		return true;
	}
}
