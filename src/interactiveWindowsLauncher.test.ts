import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const templates: URL = new URL("../scripts/windows-release/", import.meta.url);
const windowsX64: boolean = process.platform === "win32" && process.arch === "x64";

/** 使用 ZIP 入口核对内联行为和独立窗口的启动参数 */
async function windowsLauncher(): Promise<void> {
	const root: string = await realpath(await mkdtemp(join(tmpdir(), "nca-zip-launcher-")));
	try {
		const bin: string = join(root, "isolated install", "bin");
		const app: string = join(bin, "..", "versions", "fixture");
		const dist: string = join(app, "node_modules", "nano-cli-agent", "dist");
		const workspace: string = join(root, "test worktree");
		const userConfig: string = join(root, ".nano-cli-agent");
		await Promise.all([
			mkdir(bin, { recursive: true }), mkdir(dist, { recursive: true }), mkdir(workspace), mkdir(userConfig),
		]);
		const shim: string = join(bin, "nca.cmd");
		const captureSpawn: string = join(app, "capture-spawn.mjs");
		const cli: string = [
			"import { readFileSync } from 'node:fs';",
			"import { homedir } from 'node:os';",
			"import { join } from 'node:path';",
			"const input = readFileSync(0, 'utf8');",
			"const config = JSON.parse(readFileSync(join(homedir(), '.nano-cli-agent', 'settings.json'), 'utf8'));",
			"const dotenv = process.env.DOTENV_CONFIG_PATH;",
			"const result = { cwd: process.cwd(), args: process.argv.slice(2), config, input, dotenv };",
			"process.stdout.write(JSON.stringify(result));",
			"process.stderr.write('fixture-stderr');",
			"process.exitCode = process.argv.includes('--help') ? 0 : 47;",
		].join("\n");
		const settings: string = [
			"export const DEFAULT_TERMINAL_WINDOW_SIZE = { columns: 80, rows: 23 };",
			"export class TerminalWindowSettings {",
			"  /** 返回夹具设置的尺寸或模拟读取失败 */",
			"  async read() {",
			"    const value = process.env.NCA_LAUNCH_TEST_WINDOW;",
			"    if (value === 'read-error') throw new Error('无法读取窗口设置');",
			"    return value === undefined ? DEFAULT_TERMINAL_WINDOW_SIZE : JSON.parse(value);",
			"  }",
			"}",
		].join("\n");
		const capture: string = [
			"import childProcess from 'node:child_process';",
			"import { EventEmitter } from 'node:events';",
			"import { syncBuiltinESMExports } from 'node:module';",
			"/**",
			" * 记录原本交给 Windows Terminal 的参数",
			" * @param file 用于启动终端的应用别名",
			" * @param args 启动参数列表",
			" */",
			"function recordSpawn(file, args) {",
			"  process.stdout.write(JSON.stringify({ file, args }));",
			"  const child = new EventEmitter();",
			"  child.unref = child.removeAllListeners.bind(child);",
			"  process.nextTick(child.emit.bind(child, 'spawn'));",
			"  return child;",
			"}",
			"childProcess.spawn = recordSpawn;",
			"syncBuiltinESMExports();",
		].join("\n");
		const config: Record<string, string> = { defaultProfile: "zip-inline" };
		await Promise.all([
			copyFile(new URL("nca.cmd", templates), shim),
			copyFile(new URL("launch.mjs", templates), join(app, "launch.mjs")),
			copyFile(process.execPath, join(app, "node.exe")), writeFile(join(bin, "..", "current.txt"), "fixture\r\n"),
			writeFile(join(userConfig, "settings.json"), JSON.stringify(config)), writeFile(join(dist, "cli.js"), cli),
			writeFile(join(dist, "..", "package.json"), "{\"type\":\"module\"}\n"),
			writeFile(join(dist, "terminalWindowSettings.js"), settings), writeFile(captureSpawn, capture),
		]);

		const system: string = process.env["SystemRoot"] ?? "C:\\Windows";
		const command: string = join(system, "System32", "cmd.exe");
		const env: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: undefined,
			DOTENV_CONFIG_PATH: undefined, LOCALAPPDATA: root, USERPROFILE: root, NCA_LAUNCH_TEST_SHIM: shim };
		const input: string = "cli stdin 中文\n";
		/**
		 * 通过已安装的 cmd shim 调用启动器，项目路径始终独立传递
		 * @param args 由夹具控制的固定命令行参数
		 * @param overrides 传入覆盖项以捕获开窗命令或模拟用户设置
		 */
		function launch(args: string, overrides?: NodeJS.ProcessEnv): SpawnSyncReturns<string> {
			const result: SpawnSyncReturns<string> = spawnSync(command, [
				"/d", "/s", "/c", `""%NCA_LAUNCH_TEST_SHIM%" ${args}"`,
			], {
				cwd: workspace, env: { ...env, ...overrides }, input, encoding: "utf8", windowsHide: true,
				windowsVerbatimArguments: true,
			});
			assert.equal(result.error, undefined);
			return result;
		}

		const help: SpawnSyncReturns<string> = launch("--inline --help", { NCA_LAUNCH_TEST_WINDOW: "read-error" });
		assert.equal(help.status, 0, help.stderr);
		assert.deepEqual(JSON.parse(help.stdout), {
			cwd: workspace, args: ["--help"], config, input,
		});
		assert.equal(help.stderr, "fixture-stderr");
		const resume: SpawnSyncReturns<string> = launch("--inline resume \"id with spaces\"");
		assert.equal(resume.status, 47, resume.stderr);
		assert.deepEqual(JSON.parse(resume.stdout), {
			cwd: workspace, args: ["resume", "id with spaces"], config, input,
		});
		assert.equal(resume.stderr, "fixture-stderr");
		const normal: SpawnSyncReturns<string> = launch("--help");
		assert.equal(normal.status, 1);
		assert.match(normal.stderr, /Windows Terminal/u);
		assert.equal(normal.stdout, "");

		const preload: string = `--import=${pathToFileURL(captureSpawn).href}`;
		const terminal: string = join(root, "Microsoft", "WindowsApps", "wt.exe");
		/**
		 * 核对尺寸是 Windows Terminal 的全局参数，CLI 参数仍通过会话负载传递
		 * @param expected Windows Terminal 预期收到的列数和行数
		 * @param setting 夹具中的自定义尺寸或读取错误
		 */
		function verifyWindow(expected: string, setting?: string): SpawnSyncReturns<string> {
			const result: SpawnSyncReturns<string> = launch("resume", {
				NODE_OPTIONS: preload, NCA_LAUNCH_TEST_WINDOW: setting,
			});
			assert.equal(result.status, 0, result.stderr);
			assert.deepEqual(JSON.parse(result.stdout), {
				file: terminal,
				args: [
					"-w", "new", "--size", expected, "new-tab", "--startingDirectory", workspace,
					"--title", "Nano CLI Agent", join(app, "node.exe"), "--experimental-ffi",
					join(app, "launch.mjs"), "--nca-terminal-session",
					Buffer.from(JSON.stringify({ cwd: workspace, args: ["resume"] })).toString("base64url"),
				],
			});
			return result;
		}

		assert.equal(verifyWindow("80,23").stderr, "");
		assert.equal(verifyWindow("112,32", JSON.stringify({ columns: 112, rows: 32 })).stderr, "");
		assert.match(verifyWindow("80,23", "read-error").stderr, /使用默认值/u);
	} finally {
		if (await realpath(root) === root) {
			await rm(root, { recursive: true, force: true, maxRetries: 3 });
		}
	}
}

void test("Windows ZIP 的 nca 传递独立窗口尺寸且 --inline 保留当前终端行为", {
	skip: !windowsX64,
}, windowsLauncher);
