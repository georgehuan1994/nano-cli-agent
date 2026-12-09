import { spawnSync } from "node:child_process";
import {
	copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync,
	statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = realpathSync.native(fileURLToPath(new URL("../", import.meta.url)));
const templates = join(repo, "scripts", "windows-release");
const tar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");

/** 核对发布环境与打包产物使用的项目运行时 */
function checkRuntime() {
	const [major, minor] = process.versions.node.split(".").map(Number);
	if (process.platform !== "win32" || process.arch !== "x64" || major !== 26 || minor < 4) {
		throw new Error("请在 Windows x64 上使用项目的 Node 26.4 或更新的 26.x 运行 pnpm release");
	}
}

/**
 * 运行发布子步骤，仅在失败时输出诊断并停止生成发布包
 * @param executable 子进程的可执行文件
 * @param args 子进程参数
 * @param cwd 子进程工作目录
 */
function run(executable, args, cwd) {
	const result = spawnSync(executable, args, {
		cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", maxBuffer: 8 * 1024 * 1024, windowsHide: true,
	});
	if (result.error !== undefined || result.status !== 0) {
		process.stderr.write(result.stdout ?? "");
		process.stderr.write(result.stderr ?? "");
		throw new Error(`${executable} ${args.join(" ")} 执行失败，退出码 ${result.status}`, { cause: result.error });
	}
}

/**
 * 复用启动当前脚本的 pnpm，保持同一个项目级 Node
 * @param cwd 子命令的工作目录
 * @param args pnpm 子命令和参数
 */
function pnpm(cwd, args) {
	const executable = process.env.npm_execpath;
	if (executable === undefined) {
		throw new Error("请从项目运行 pnpm release");
	}

	if (executable.toLowerCase().endsWith(".exe")) {
		run(executable, args, cwd);
	} else {
		run(process.execPath, [executable, ...args], cwd);
	}
}

/**
 * 按仓库锁文件准备普通目录布局的生产依赖
 * @param app 发布包内的运行目录
 */
function stageDependencies(app) {
	for (const file of ["package.json", "pnpm-lock.yaml"]) {
		copyFileSync(join(repo, file), join(app, file));
	}

	const config = readFileSync(join(repo, "pnpm-workspace.yaml"), "utf8").trimEnd();
	// ZIP 内的依赖目录对安装后的路径独立，保留仓库的原生依赖构建配置
	writeFileSync(join(app, "pnpm-workspace.yaml"), [
		config, "nodeLinker: hoisted", "packageImportMethod: copy", "enableGlobalVirtualStore: false", "",
	].join("\n"), "utf8");
	pnpm(app, ["install", "--prod", "--frozen-lockfile"]);
	for (const file of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]) {
		unlinkSync(join(app, file));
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

/** 按当前版本构建可在 Windows 上独立安装的 ZIP */
function buildRelease() {
	checkRuntime();
	const envFile = join(repo, ".env");
	if (!statSync(envFile, { throwIfNoEntry: false })?.isFile()) {
		throw new Error("请先在项目目录准备 .env，再运行 pnpm release");
	}

	const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
	const output = join(repo, "release");
	mkdirSync(output, { recursive: true });
	if (lstatSync(output).isSymbolicLink() || realpathSync.native(output) !== output) {
		throw new Error(`无法使用发布目录 ${output}`);
	}

	const name = `${manifest.name}-${manifest.version}-windows-x64.zip`;
	const artifact = join(output, name);
	process.stdout.write(`正在构建 Nano CLI Agent ${manifest.version}（Windows x64）\n`);
	pnpm(repo, ["build"]);
	const stage = mkdtempSync(join(output, ".staging-"));
	try {
		const bundle = join(stage, "bundle");
		const app = join(bundle, "app");
		mkdirSync(app, { recursive: true });
		process.stdout.write("正在准备安装文件和生产依赖\n");
		pnpm(repo, ["pack", "--pack-destination", stage]);
		stageDependencies(app);
		const packageRoot = join(app, "node_modules", manifest.name);
		mkdirSync(packageRoot);
		run(tar, ["-xf", join(stage, `${manifest.name}-${manifest.version}.tgz`), "--strip-components", "1",
			"-C", packageRoot], stage);
		const cli = join(packageRoot, "dist", "cli.js");
		if (!statSync(join(packageRoot, "dist", "native", "nano-windows-launcher.exe")).isFile()) {
			throw new Error("发布包缺少 Windows x64 宿主启动器");
		}

		copyFileSync(process.execPath, join(app, "node.exe"));
		const installerFiles = ["install.cmd", "install.mjs", "agi.cmd"];
		for (const file of installerFiles) {
			copyFileSync(join(templates, file), join(bundle, file));
		}

		copyFileSync(join(templates, "launch.mjs"), join(app, "launch.mjs"));
		process.stdout.write(`正在验证随包 Node.js ${process.version}、原生依赖和 CLI 入口\n`);
		checkBundle(app, cli);
		copyFileSync(envFile, join(app, ".env"));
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
		"安装完成后，重新打开终端，在目标目录输入 agi 即可打开独立的 Windows Terminal 窗口。",
		"",
	].join("\n"));
}

buildRelease();
