import {
	copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync,
	statSync,
} from "node:fs";
import { join } from "node:path";

import { pnpm, releaseEnvironment, repo, run, stageDependencies } from "./release-common.mjs";
const templates = join(repo, "scripts", "windows-release");
const tar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");

/**
 * 核对发布环境与打包产物使用的项目运行时
 * @param version 项目 Node 的版本号
 */
function checkRuntime(version) {
	const [major, minor] = version.split(".").map(Number);
	if (process.platform !== "win32" || process.arch !== "x64" || major !== 26 || minor < 4) {
		throw new Error("请在 Windows x64 上使用项目的 Node 26.4 或更新的 26.x");
	}
}

/**
 * 核对 Windows 原生依赖和打包入口都能由随包 Node 加载
 * @param app 发布包内的运行目录
 * @param cli 已解包的 Nano CLI 入口
 */
function checkBundle(app, cli) {
	for (const entry of readdirSync(app, { recursive: true, withFileTypes: true })) {
		if (entry.isSymbolicLink()) {
			throw new Error(`发布包包含无法独立安装的链接 ${join(entry.parentPath, entry.name)}`);
		}
	}

	const node = join(app, "node.exe");
	run(node, ["--experimental-ffi", "--input-type=module", "-e", [
		"await import('@opentui/core')", "await import('node-pty')",
		"await import('koffi')", "await import('@deepseek-ai/dsh-sandbox-windows-acl')",
	].join("; ")], app);
	run(node, [cli, "--help"], app);
}

/**
 * 构建 Windows 运行包，按调用方式执行安装或生成 ZIP
 * @param runtime 随包 Node 的路径和版本
 * @param installAfterBuild 是否直接安装构建产物
 */
export function buildRelease(runtime, installAfterBuild) {
	checkRuntime(runtime.version);
	const envFile = join(repo, ".env");
	if (!statSync(envFile, { throwIfNoEntry: false })?.isFile()) {
		throw new Error("请先在项目目录准备 .env");
	}

	const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
	const output = join(repo, "release");
	mkdirSync(output, { recursive: true });
	if (lstatSync(output).isSymbolicLink() || realpathSync.native(output) !== output) {
		throw new Error(`无法使用发布目录 ${output}`);
	}

	const name = `${manifest.name}-${manifest.version}-windows-x64.zip`;
	const artifact = join(output, name);
	const env = releaseEnvironment();
	process.stdout.write(`正在构建 Nano CLI Agent ${manifest.version}（Windows x64）\n`);
	pnpm(repo, ["build"]);
	const stage = mkdtempSync(join(output, ".staging-"));
	try {
		const bundle = join(stage, "bundle");
		const app = join(bundle, "app");
		mkdirSync(app, { recursive: true });
		process.stdout.write("正在准备安装文件和生产依赖\n");
		pnpm(repo, ["pack", "--pack-destination", stage], env);
		stageDependencies(app, env);
		const packageRoot = join(app, "node_modules", manifest.name);
		mkdirSync(packageRoot);
		run(tar, ["-xf", join(stage, `${manifest.name}-${manifest.version}.tgz`), "--strip-components", "1",
			"-C", packageRoot], stage);
		const cli = join(packageRoot, "dist", "cli.js");
		if (!statSync(join(packageRoot, "dist", "native", "nano-windows-launcher.exe")).isFile()) {
			throw new Error("发布包缺少 Windows x64 宿主启动器");
		}

		copyFileSync(runtime.executable, join(app, "node.exe"));
		const installerFiles = ["install.cmd", "install.mjs", "nca.cmd"];
		for (const file of installerFiles) {
			copyFileSync(join(templates, file), join(bundle, file));
		}

		copyFileSync(join(templates, "launch.mjs"), join(app, "launch.mjs"));
		process.stdout.write(`正在验证随包 Node.js v${runtime.version}、原生依赖和 CLI 入口\n`);
		checkBundle(app, cli);
		copyFileSync(envFile, join(app, ".env"));
		if (installAfterBuild) {
			// 安装继承启动 pnpm 的权限，避免仓库内的 Node 带 Low 完整性标签时无法写入用户目录
			run(process.execPath, [join(bundle, "install.mjs")], bundle, process.env, "inherit");
			return;
		}

		process.stdout.write("正在生成 ZIP 安装包\n");
		const archive = join(stage, name);
		// 显式列出根条目，避免带 ./ 前缀的 ZIP 在 Windows 资源管理器中显示为空
		run(tar, ["-a", "-cf", archive, "-C", bundle, ...installerFiles, "app"], stage);
		renameSync(archive, artifact);
	} finally {
		// 回收由本次发布创建且仍位于真实发布目录下的暂存区
		if (realpathSync.native(stage) === stage) {
			rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
		}
	}

	process.stdout.write([
		`发布包已生成 ${artifact}`,
		"",
		"选择「全部解压」，双击 install.cmd 安装或覆盖安装。",
		"安装完成后，重新打开终端，在目标目录输入 nca 即可打开独立的 Windows Terminal 窗口。",
		"",
	].join("\n"));
}
