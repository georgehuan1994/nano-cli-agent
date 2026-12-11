import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	chmodSync, cpSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync,
	rmSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const marker = "# Nano CLI Agent 安装程序管理此入口";

/**
 * 确认安装目录没有通过链接指向其他路径
 * @param path 预期安装目录
 */
function prepareDirectory(path) {
	mkdirSync(path, { recursive: true });
	if (realpathSync(path) !== path) {
		throw new Error(`安装路径必须是真实目录 ${path}`);
	}
}

/**
 * 提交完整的新入口或版本指针
 * @param target 要替换的路径
 * @param contents 写入内容
 * @param mode POSIX 文件权限
 * @param createOnly 首次安装时要求目标不存在
 */
function replaceFile(target, contents, mode, createOnly = false) {
	const temporary = `${target}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, contents, { flag: "wx", mode });
		chmodSync(temporary, mode);
		if (createOnly) {
			linkSync(temporary, target);
		} else {
			renameSync(temporary, target);
		}
	} finally {
		rmSync(temporary, { force: true });
	}
}

/** 核对发布包、安装候选版本并提交当前版本 */
async function install() {
	if (process.platform !== "linux" || process.arch !== "x64" || process.getuid() === 0) {
		throw new Error("请在 Linux x64 上以普通用户运行 install.sh。");
	}

	const bundle = fileURLToPath(new URL("./", import.meta.url));
	const home = realpathSync(homedir());
	const root = join(home, ".local", "share", "nano-cli-agent");
	const versions = join(root, "versions");
	const bin = join(home, ".local", "bin");
	prepareDirectory(versions);
	prepareDirectory(bin);
	const shim = join(bin, "nca");
	const command = readFileSync(join(bundle, "nca"), "utf8");
	const version = mkdtempSync(join(versions, "install-"));
	let activated = false;
	try {
		cpSync(join(bundle, "app"), version, { recursive: true });
		const result = spawnSync(join(version, "node"), ["--experimental-ffi", join(version, "launch.mjs"), "--help"], {
			cwd: home, stdio: "pipe",
		});
		if (result.error !== undefined || result.status !== 0) {
			throw new Error("无法启动安装候选版本，请检查系统和发布包。", { cause: result.error });
		}

		const dist = join(version, "node_modules", "nano-cli-agent", "dist");
		const { installUserSettings } = await import(pathToFileURL(join(dist, "installUserSettings.js")).href);
		const { userSettingsPath } = await import(pathToFileURL(join(dist, "settings.js")).href);
		/** 重新检查入口并在用户配置锁内切换当前版本 */
		function activate() {
			const existing = lstatSync(shim, { throwIfNoEntry: false });
			const previous = existing?.isFile() ? readFileSync(shim, "utf8") : undefined;
			if (existing && previous?.split("\n", 3)[1] !== marker) {
				throw new Error(`已有用户命令 ${shim}，请先将它移到其他位置。`);
			}

			if (previous !== command) {
				replaceFile(shim, command, 0o755, existing === undefined);
			}

			replaceFile(join(root, "current"), `${basename(version)}\n`, 0o644);
			activated = true;
		}

		await installUserSettings(userSettingsPath(), activate);
	} catch (error) {
		if (!activated) {
			rmSync(version, { recursive: true, force: true });
		}
		throw error;
	}

	console.log(`Nano CLI Agent 已安装到 ${root}`);
	console.log('在工作区运行 nca。若当前 PATH 未包含 ~/.local/bin，请运行 export PATH="$HOME/.local/bin:$PATH"');
}

try {
	await install();
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}
