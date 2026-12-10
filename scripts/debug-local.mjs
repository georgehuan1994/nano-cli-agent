import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	constants as fsConstants, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync,
	readFileSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { constants, homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const dependencyFiles = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"];

/**
 * 判断预定路径是否在给定目录内或与它相同
 * @param directory 已解析的目录路径
 * @param target 要检查的绝对路径
 */
function contains(directory, target) {
	const offset = relative(directory, target);
	return !isAbsolute(offset) && offset !== ".." && !offset.startsWith(`..${sep}`);
}

/**
 * 核对缓存目录是实际目录，避免通过联接安装或清理其他位置
 * @param directory 要检查的绝对目录路径
 */
function realDirectory(directory) {
	const entry = lstatSync(directory);
	const actual = realpathSync.native(directory);
	if (!entry.isDirectory() || entry.isSymbolicLink() || relative(directory, actual) !== "") {
		throw new Error(`本地执行调试需要真实目录 ${directory}`);
	}

	return actual;
}

/**
 * 创建或复用已经逐级核对的缓存子目录
 * @param parent 已核对的父目录
 * @param name 固定目录名或缓存指纹
 */
function cacheDirectory(parent, name) {
	const directory = join(parent, name);
	mkdirSync(directory, { recursive: true });
	return realDirectory(directory);
}

/**
 * 只清理当前进程自己创建的缓存子目录
 * @param parent 创建目录时使用的已核对父路径
 * @param directory 本次运行创建的唯一目录
 */
function removeGeneratedDirectory(parent, directory) {
	const actual = realDirectory(directory);
	if (relative(parent, actual) === "" || !contains(parent, actual)) {
		throw new Error(`无法清理本地调试目录 ${directory}`);
	}

	rmSync(actual, { recursive: true, force: true, maxRetries: 3 });
}

/**
 * 运行构建或安装子进程，避免调试器附到这些临时进程
 * @param program 受信任的构建入口
 * @param args 作为参数传递的选项
 * @param cwd 子进程的工作目录
 */
function prepare(program, args, cwd) {
	const env = { ...process.env };
	delete env.NODE_OPTIONS;
	delete env.VSCODE_INSPECTOR_OPTIONS;
	delete env.NODE_INSPECT_RESUME_ON_START;
	const result = spawnSync(program, args, { cwd, env, stdio: "inherit", windowsHide: true });
	if (result.error !== undefined || result.status !== 0) {
		throw new Error(`本地调试准备失败 ${program}`, { cause: result.error });
	}
}

/**
 * 检查从 pnpm 运行时复制的 Node 是安装目录中的独立文件
 * @param installation 外部依赖安装目录
 */
function installedNode(installation) {
	const executable = join(installation, "node.exe");
	const stat = lstatSync(executable);
	if (!stat.isFile() || stat.nlink !== 1 || !contains(installation, realpathSync.native(executable))) {
		throw new Error(`调试运行时不在外部安装目录 ${installation}`);
	}

	return executable;
}

/**
 * 按锁文件复用已完成的安装，首次并行启动时分别安装到独立目录
 * @param repo 源码仓库真实路径
 * @param base 工作区之外的调试缓存路径
 */
function installDependencies(repo, base) {
	/**
	 * 读取决定依赖安装的文件快照
	 * @param name pnpm 配置文件名
	 */
	function readInput(name) {
		return { name, contents: readFileSync(join(repo, name)) };
	}

	const inputs = dependencyFiles.map(readInput);
	const key = createHash("sha256").update("isolated-runtime\0");
	for (const { name, contents } of inputs) {
		key.update(name).update("\0").update(contents).update("\0");
	}

	const generations = cacheDirectory(base, key.digest("hex").slice(0, 24));
	for (const entry of readdirSync(generations, { withFileTypes: true })) {
		if (entry.isDirectory() && entry.name.startsWith("install-")) {
			const directory = realDirectory(join(generations, entry.name));
			if (existsSync(join(directory, "ready")) && existsSync(join(directory, "node.exe"))) {
				return { directory, executable: installedNode(directory) };
			}
		}
	}

	const directory = mkdtempSync(join(generations, "install-"));
	try {
		for (const { name, contents } of inputs) {
			writeFileSync(join(directory, name), contents);
		}

		// pnpm 在 Windows 上可由 cmd shim 安装，命令使用固定文本，路径通过 cwd 传入
		// 复制独立依赖，避免受限工作区中的硬链接与运行副本共享文件
		prepare(process.env.ComSpec ?? "cmd.exe", [
			"/d", "/s", "/c",
			"pnpm --config.package-import-method=copy --config.enable-global-virtual-store=false install --frozen-lockfile",
		], directory);
		// pnpm 安装运行时仍可能使用跨项目硬链接，因此单独复制入口二进制
		copyFileSync(join(directory, "node_modules", ".bin", "node.exe"), join(directory, "node.exe"), fsConstants.COPYFILE_EXCL);
		const executable = installedNode(directory);
		writeFileSync(join(directory, "ready"), "", { flag: "wx" });
		return { directory, executable };
	} catch (error) {
		removeGeneratedDirectory(generations, directory);
		throw error;
	}
}

/**
 * 将仓库快照编译到外部目录并让调试器绑定仓库原有的 TypeScript 文件
 * @param repo 源码仓库真实路径
 * @param launch 本次会话独占的运行目录
 * @param installation 依赖安装目录及其独立 Node
 */
function buildDebugCopy(repo, launch, installation) {
	const dist = join(launch, "dist");
	// 编译器从快照所在的外部目录解析依赖，源码映射仍指向开发者的仓库
	cpSync(join(repo, "src"), join(launch, "src"), { recursive: true });
	cpSync(join(repo, "evals", "data"), join(launch, "evals", "data"), { recursive: true });
	for (const name of ["package.json", "tsconfig.json", "tsconfig.build.json"]) {
		copyFileSync(join(repo, name), join(launch, name));
	}

	const sourceRoot = pathToFileURL(`${join(repo, "src")}${sep}`).href;
	const compiler = join(installation.directory, "node_modules", "typescript", "lib", "tsc.js");
	prepare(installation.executable, [
		compiler, "-p", "tsconfig.build.json", "--outDir", dist, "--sourceMap", "--sourceRoot", sourceRoot,
	], launch);
	prepare(installation.executable, [join(repo, "scripts", "build-windows-launcher.mjs"), join(dist, "native")], repo);
}

/**
 * 在真实仓库中启动外部副本，保留 VS Code 注入的子进程调试配置
 * @param repo 源码仓库真实路径
 * @param entry 编译后的 CLI 绝对路径
 * @param executable 仓库外的 Node 绝对路径
 * @param args 要转发给 CLI 的参数
 */
async function runDebugCopy(repo, entry, executable, args) {
	const child = spawn(executable, ["--experimental-ffi", entry, ...args], { cwd: repo, stdio: "inherit" });
	/**
	 * 将 VS Code 发给启动进程的停止信号转发给 CLI
	 * @param signal 收到的终止信号
	 */
	function forward(signal) {
		child.kill(signal);
	}

	process.on("SIGINT", forward);
	process.on("SIGTERM", forward);
	try {
		const [status, signal] = await once(child, "exit");
		return status ?? 128 + (constants.signals[signal] ?? 0);
	} finally {
		process.off("SIGINT", forward);
		process.off("SIGTERM", forward);
	}
}

/** 准备本地执行调试所用的独立运行副本 */
async function main() {
	if (process.platform !== "win32" || process.arch !== "x64") {
		throw new Error("本地执行调试需要 Windows x64。");
	}

	const repo = realpathSync.native(fileURLToPath(new URL("../", import.meta.url)));
	const home = realpathSync.native(homedir());
	const parent = join(home, ".nano-cli-agent");
	const debugCache = join(parent, "debug");
	if (contains(repo, debugCache) || contains(debugCache, repo)) {
		throw new Error("Nano 调试缓存必须与源码仓库分开。");
	}

	const base = cacheDirectory(cacheDirectory(home, ".nano-cli-agent"), "debug");
	const installation = installDependencies(repo, base);
	const launch = mkdtempSync(join(installation.directory, "launch-"));
	const dist = join(launch, "dist");
	try {
		buildDebugCopy(repo, launch, installation);
		process.exitCode = await runDebugCopy(repo, join(dist, "cli.js"), installation.executable, process.argv.slice(2));
	} finally {
		removeGeneratedDirectory(installation.directory, launch);
	}
}

await main();
