import type { TTerminalEvent } from "./types.js";

/** 独立于模型日志的原始 VT 回放上限，单位为字节 */
const MAX_REPLAY_BYTES: number = 256 * 1024;

/**
 * 检查 Windows 控制台字符尺寸能否安全写入 COORD
 * @param value 需要验证的列数或行数
 */
export function isTerminalDimension(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 0x7fff;
}

interface ITerminalListener {
	/** 当前界面连接和在途输入共用的生命周期 */
	readonly lifetime: AbortController;
	/** 只由可信终端组件接收的事件 */
	readonly receive: (event: TTerminalEvent) => void;
}

export interface ITerminalSubscription {
	/** 此连接有效时用于授权输入和调整尺寸 */
	readonly signal: AbortSignal;
	/** 解除显示连接并使其输入失效 */
	detach(): void;
}

/** 为单个宿主 PTY 保留独立的有界 VT 回放，并将原始字节交给当前界面 */
export class TerminalOutput {
	#history: Uint8Array | undefined;
	#used: number = 0;
	#next: number = 0;
	#closed: boolean = false;
	#listener: ITerminalListener | undefined;

	/**
	 * 记录要送到终端组件的原始 VT 字节
	 * @param bytes 从真实 PTY 得到的字节
	 */
	public append(bytes: Uint8Array): void {
		if (this.#closed || bytes.length === 0) {
			return;
		}

		const history: Uint8Array = this.#history ??= new Uint8Array(MAX_REPLAY_BYTES);
		const tail: Uint8Array = bytes.subarray(Math.max(0, bytes.length - history.length));
		const first: number = Math.min(tail.length, history.length - this.#next);
		history.set(tail.subarray(0, first), this.#next);
		history.set(tail.subarray(first), 0);
		this.#next = (this.#next + tail.length) % history.length;
		this.#used = Math.min(this.#used + tail.length, history.length);

		const listener: ITerminalListener | undefined = this.#listener;
		if (listener !== undefined) {
			this.#notify(listener, { type: "output", bytes: Uint8Array.from(bytes) });
		}
	}

	/**
	 * 连接唯一的终端组件并先交付已有回放
	 * @param receive 可信界面注册的原始输出接收器
	 */
	public attach(receive: (event: TTerminalEvent) => void): ITerminalSubscription | undefined {
		if (this.#closed || this.#listener !== undefined) {
			return undefined;
		}

		const listener: ITerminalListener = { lifetime: new AbortController(), receive };
		this.#listener = listener;
		const history: Uint8Array | undefined = this.#history;
		if (history !== undefined && this.#used > 0) {
			const replay: Uint8Array = new Uint8Array(this.#used);
			const start: number = (this.#next - this.#used + history.length) % history.length;
			const first: number = Math.min(this.#used, history.length - start);
			replay.set(history.subarray(start, start + first));
			replay.set(history.subarray(0, this.#used - first), first);
			this.#notify(listener, { type: "output", bytes: replay });
		}

		return { signal: listener.lifetime.signal, detach: this.#detach.bind(this, listener) };
	}

	/** 撤销后立即关停连接并释放原始 VT 回放 */
	public close(): void {
		this.#closed = true;
		this.#history = undefined;
		const listener: ITerminalListener | undefined = this.#listener;
		if (listener !== undefined) {
			this.#detach(listener);
			this.#notify(listener, { type: "closed" });
		}
	}

	/**
	 * 释放指定的终端租用，旧界面不能影响新界面
	 * @param listener 当前要释放的连接
	 */
	#detach(listener: ITerminalListener): void {
		if (this.#listener === listener) {
			this.#listener = undefined;
		}

		listener.lifetime.abort();
	}

	/**
	 * 交付事件，界面失效时只释放界面连接
	 * @param listener 接收本次事件的界面
	 * @param event 原始数据或退出通知
	 */
	#notify(listener: ITerminalListener, event: TTerminalEvent): void {
		try {
			listener.receive(event);
		} catch {
			this.#detach(listener);
		}
	}
}
