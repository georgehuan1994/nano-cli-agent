import { spawn } from "node:child_process";
import { once } from "node:events";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const sessionFlag = "--nca-terminal-session";
const launcher = fileURLToPath(import.meta.url);
const cliEntry = new URL("./node_modules/nano-cli-agent/dist/cli.js", import.meta.url);

/**
 * 转义 Windows Terminal 自己识别的多命令分隔符
 * @param value 要作为单个终端参数传递的字符串
 */
function escapeTerminalArgument(value) {
	return value.replaceAll(";", "\\;");
}

/** 读取开窗尺寸，用户设置暂时无法访问时仍允许打开窗口 */
async function readTerminalWindowSize() {
	const { DEFAULT_TERMINAL_WINDOW_SIZE, TerminalWindowSettings } =
		await import(new URL("./terminalWindowSettings.js", cliEntry).href);
	try {
		return await new TerminalWindowSettings().read();
	} catch {
		process.stderr.write("无法读取 nca 独立窗口尺寸，使用默认值。\n");
		return DEFAULT_TERMINAL_WINDOW_SIZE;
	}
}

/**
 * 从标准的用户应用别名位置启动独立窗口，避免从工作目录搜寻可执行文件
 * @param args 调用者交给 Nano 的参数
 */
async function openTerminal(args) {
	const localAppData = process.env.LOCALAPPDATA;
	if (localAppData === undefined || !isAbsolute(localAppData)) {
		throw new Error("无法确定 Windows Terminal 的应用别名目录。");
	}

	const terminal = join(localAppData, "Microsoft", "WindowsApps", "wt.exe");
	const { columns, rows } = await readTerminalWindowSize();
	const cwd = process.cwd();
	// 单独传递工作目录和 CLI 参数，避免再次由终端解释路径或参数中的特殊字符
	const payload = Buffer.from(JSON.stringify({ cwd, args }), "utf8").toString("base64url");
	// Windows Terminal 会把启动时的窗口显示状态传给新窗口，因此这里保持可见
	const child = spawn(terminal, [
		"-w", "new", "--size", `${columns},${rows}`, "new-tab", "--startingDirectory", escapeTerminalArgument(cwd),
		"--title", "Nano CLI Agent", escapeTerminalArgument(process.execPath),
		"--experimental-ffi", escapeTerminalArgument(launcher), sessionFlag, payload,
	], { detached: true, stdio: "ignore" });
	try {
		await once(child, "spawn");
	} catch (error) {
		throw new Error("无法打开 Windows Terminal，请确认已安装并启用 wt.exe 应用执行别名。", { cause: error });
	}

	child.unref();
}

/**
 * 验证编码中的每一项都是独立的 CLI 字符串参数
 * @param value 解码出的单个参数
 */
function isString(value) {
	return typeof value === "string";
}

/**
 * 在当前进程加载 CLI，继承终端流并读取安装版配置
 * @param cwd 用户调用时所在的工作目录
 * @param args 传给 CLI 的原始参数
 */
async function startCli(cwd, args) {
	process.chdir(cwd);
	process.env.DOTENV_CONFIG_PATH = fileURLToPath(new URL("./.env", import.meta.url));
	process.argv.splice(1, process.argv.length - 1, fileURLToPath(cliEntry), ...args);
	await import(cliEntry.href);
}

/**
 * 从独立终端开窗时传递的负载中恢复工作目录和参数
 * @param payload 上一级入口传给终端的编码参数
 */
async function startSession(payload) {
	const { cwd, args } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
	if (typeof cwd !== "string" || !isAbsolute(cwd) || !Array.isArray(args) || !args.every(isString)) {
		throw new Error("Nano 终端启动参数无效。");
	}

	await startCli(cwd, args);
}

/**
 * 让独立诊断沿用调用终端并直接返回结果与退出状态
 * @param args 传给 CLI 的原始参数
 */
async function isDoctorCommand(args) {
	if (!args.includes("doctor")) {
		return false;
	}

	const { parseInteractiveOptions } = await import(new URL("./interactiveOptions.js", cliEntry).href);
	try {
		return parseInteractiveOptions(args).doctor !== undefined;
	} catch {
		return false;
	}
}

/** 分发独立窗口、当前终端和新窗口内的 Nano 会话 */
async function main() {
	if (process.platform !== "win32" || process.arch !== "x64") {
		throw new Error("nca 启动入口需要 Windows x64。");
	}

	const args = process.argv.slice(2);
	if (args[0] === sessionFlag && args.length === 2) {
		await startSession(args[1]);
	} else if (args[0] === "--inline") {
		await startCli(process.cwd(), args.slice(1));
	} else if (await isDoctorCommand(args)) {
		await startCli(process.cwd(), args);
	} else {
		await openTerminal(args);
	}
}

try {
	await main();
} catch (error) {
	process.stderr.write(`${error instanceof Error ? error.message : "Nano CLI Agent 启动失败。"}\n`);
	process.exitCode = 1;
}
