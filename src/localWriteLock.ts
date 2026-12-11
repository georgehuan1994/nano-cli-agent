import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server, type Socket } from "node:net";

/**
 * 拒绝向同名独占地址意外连入的客户端发送数据
 * @param socket 本地客户端
 */
function rejectConnection(socket: Socket): void {
	socket.destroy();
}

/**
 * 独占绑定本地地址，进程终止后由操作系统自动释放
 * @param namespace 用途名称，区分会话和设置
 * @param directory 已规范化的目录
 * @param id 目录中需要独占写入的记录名
 */
export async function acquireLocalWriteLock(
	namespace: "session" | "settings", directory: string, id: string,
): Promise<Server | undefined> {
	const identity: string = process.platform === "win32" ? directory.toLowerCase() : directory;
	const key: string = createHash("sha256").update(identity).update("\0").update(id).digest("hex");
	const name: string = `nca-${namespace}-${key}`;
	const path: string = process.platform === "win32" ? `\\\\.\\pipe\\${name}` : `\0${name}`;
	const server: Server = createServer(rejectConnection);
	try {
		// Linux 的抽象 socket 和 Windows 的命名 pipe 不会留下过期的磁盘锁
		server.listen({ path, exclusive: true });
		await once(server, "listening");
		server.unref();
		return server;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "EADDRINUSE") {
			return undefined;
		}

		throw error;
	}
}

/**
 * 等待系统释放本地地址
 * @param server 持有独占绑定的进程对象
 */
export async function releaseLocalWriteLock(server: Server): Promise<void> {
	const closed: Promise<unknown[]> = once(server, "close");
	server.close();
	await closed;
}
