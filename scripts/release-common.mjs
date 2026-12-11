import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const repo = realpathSync.native(fileURLToPath(new URL("../", import.meta.url)));

/**
 * 将公开配置示例复制到归档根目录下的配置目录
 * @param bundle 发布包内容的暂存目录
 */
export function stageSettingsExample(bundle) {
	const directory = join(bundle, ".nca");
	mkdirSync(directory);
	copyFileSync(join(repo, ".nca", "settings.example.json"), join(directory, "settings.example.json"));
}

/** 从包管理器子进程环境中移除运行时配置和常见加载器变量 */
export function releaseEnvironment() {
	const env = { ...process.env };
	for (const name of Object.keys(env)) {
		if (/^(OPENAI_|DEEPSEEK_|LMNR_|DOTENV_|NODE_OPTIONS$|LD_)/iu.test(name)) {
			delete env[name];
		}
	}

	return env;
}

/**
 * 运行构建或安装子步骤，失败时输出诊断并停止流程
 * @param executable 子进程的可执行文件
 * @param args 子进程参数
 * @param cwd 子进程工作目录
 * @param env 子进程使用的环境
 * @param stdio 子进程的标准流设置，默认仅在失败时显示输出
 * @returns 默认捕获的标准输出，继承标准流时为空字符串
 */
export function run(executable, args, cwd, env = process.env, stdio = ["ignore", "pipe", "pipe"]) {
	const result = spawnSync(executable, args, {
		cwd, env, stdio, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, windowsHide: true,
	});
	if (result.error !== undefined || result.status !== 0) {
		process.stderr.write(result.stdout ?? "");
		process.stderr.write(result.stderr ?? "");
		throw new Error(`${executable} ${args.join(" ")} 执行失败，退出码 ${result.status}`, { cause: result.error });
	}

	return result.stdout ?? "";
}

/**
 * 复用启动当前脚本的 pnpm，由它选择项目脚本的 Node 版本
 * @param cwd 子命令的工作目录
 * @param args pnpm 子命令和参数
 * @param env 子进程使用的环境
 */
export function pnpm(cwd, args, env = process.env) {
	const executable = process.env.npm_execpath;
	if (executable === undefined) {
		throw new Error("请从项目运行 pnpm release 或 pnpm build:install");
	}

	if (executable.toLowerCase().endsWith(".exe")) {
		return run(executable, args, cwd, env);
	}

	return run(process.execPath, [executable, ...args], cwd, env);
}

/** 从 pnpm 读取项目固定的 Node 路径和版本 */
export function projectRuntime() {
	const probe = "JSON.stringify({ executable: process.execPath, version: process.versions.node })";
	return JSON.parse(pnpm(repo, ["exec", "node", "-p", probe]));
}

/**
 * 按仓库锁文件准备普通目录布局的生产依赖
 * @param app 发布包内的运行目录
 * @param env 子进程使用的环境
 */
export function stageDependencies(app, env = process.env) {
	for (const file of ["package.json", "pnpm-lock.yaml"]) {
		copyFileSync(join(repo, file), join(app, file));
	}

	const platformConfig = process.platform === "linux" ? ["ignoreScripts: true"] : [];
	const config = readFileSync(join(repo, "pnpm-workspace.yaml"), "utf8").trimEnd();
	// 发布包依赖路径独立，Linux 的 PTY 由随包监督器提供
	writeFileSync(join(app, "pnpm-workspace.yaml"), [
		config, "nodeLinker: hoisted", "packageImportMethod: copy", "enableGlobalVirtualStore: false",
		...platformConfig, "",
	].join("\n"), "utf8");
	pnpm(app, ["install", "--prod", "--frozen-lockfile"], env);
	for (const file of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]) {
		unlinkSync(join(app, file));
	}
}
