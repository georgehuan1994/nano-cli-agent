import { type IPty, spawn } from "node-pty";

import { isTerminalDimension } from "../terminalOutput.js";

/**
 * 退出独立的 ConPTY 宿主，避免库保留的句柄阻止主程序退出
 * @param code 宿主自身的退出状态
 */
function leave(code: number = 0): never {
	process.exit(code);
}

/** 结束只负责转发终端数据的独立进程 */
function run(): void {
	const [launcher, ...args]: string[] = process.argv.slice(2);
	if (launcher === undefined || process.send === undefined) {
		leave(2);
	}

	// 这里只接收启动器和控制端点，实际执行参数经 supervisor 的私有管道传输
	const terminal: IPty = spawn(launcher, args, {
		name: "xterm-256color", cols: 80, rows: 24, useConptyDll: true, cwd: process.cwd(), env: process.env,
	});
	delete process.env["NANO_WINDOWS_LAUNCHER_HANDSHAKE"];
	let pending: number = 0;
	let paused: boolean = false;

	/**
	 * 发送一段输出的完成事件后继续读取
	 * @param error IPC 输出队列已经关闭时的传输错误
	 */
	function resume(error: unknown): void {
		if (error instanceof Error) {
			leave(1);
		}

		pending--;
		if (paused && pending === 0) {
			paused = false;
			terminal.resume();
		}
	}

	/**
	 * 将真实终端输出通过 IPC 交回 supervisor
	 * @param text PTY 解码得到的 UTF-8 数据
	 */
	function output(text: string): void {
		pending++;
		if (process.send?.({ type: "data", text }, resume) === false) {
			paused = true;
			terminal.pause();
		}
	}

	/**
	 * 接受实际终端输入或尺寸变化，忽略非终端消息
	 * @param message 可信 supervisor 发送的操作
	 */
	function receive(message: unknown): void {
		if (typeof message !== "object" || !message || !("type" in message)) {
			return;
		}

		if (message.type === "input" && "data" in message &&
			(typeof message.data === "string" || Buffer.isBuffer(message.data))) {
			terminal.write(message.data);
		} else if (message.type === "resize" && "columns" in message && "rows" in message &&
			isTerminalDimension(message.columns) && isTerminalDimension(message.rows)) {
			terminal.resize(message.columns, message.rows);
		}
	}

	/** 输出已被 IPC 排空时让宿主正常退出 */
	function flushed(): void {
		leave();
	}

	/** launcher 退出后让排队输出先交付，再显式退出宿主 */
	function exited(): void {
		if (process.connected) {
			process.send?.({ type: "closed" }, flushed);
		} else {
			leave();
		}
	}

	/** 监督进程消失时结束所有属于此宿主的资源 */
	function disconnected(): void {
		try {
			terminal.kill();
		} finally {
			leave(1);
		}
	}

	terminal.onData(output);
	terminal.onExit(exited);
	process.on("message", receive);
	process.once("disconnect", disconnected);
	process.send({ type: "pid", pid: terminal.pid });
}

run();
