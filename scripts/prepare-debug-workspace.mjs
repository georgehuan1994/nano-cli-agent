import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 确认调试目录是真实子目录，避免向链接指向的其他位置授予写权限
 * @param directory 要校验的预定路径
 */
function verifyDirectory(directory) {
	const stat = lstatSync(directory);
	if (!stat.isDirectory() || stat.isSymbolicLink() || relative(directory, realpathSync.native(directory)) !== "") {
		throw new Error(`本地执行调试需要真实目录 ${directory}`);
	}
}

const root = realpathSync.native(fileURLToPath(new URL("../", import.meta.url)));
const settings = join(root, ".vscode");
verifyDirectory(settings);

const workspace = join(settings, "nano-workspace");
mkdirSync(workspace, { recursive: true });
verifyDirectory(workspace);
