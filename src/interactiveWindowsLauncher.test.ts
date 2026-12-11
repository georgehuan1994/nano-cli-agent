import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const templates: URL = new URL("../scripts/windows-release/", import.meta.url);
const windowsX64: boolean = process.platform === "win32" && process.arch === "x64";

/** 暂时复制安装入口并核对 --inline 的参数、终端流和退出码 */
async function inlineWindowsLauncher(): Promise<void> {
	const root: string = await realpath(await mkdtemp(join(tmpdir(), "nca-zip-launcher-")));
	try {
		const bin: string = join(root, "isolated install", "bin");
		const app: string = join(bin, "..", "versions", "fixture");
		const dist: string = join(app, "node_modules", "nano-cli-agent", "dist");
		const workspace: string = join(root, "test worktree");
		await Promise.all([mkdir(bin, { recursive: true }), mkdir(dist, { recursive: true }), mkdir(workspace)]);
		const shim: string = join(bin, "nca.cmd");
		const cli: string = [
			"import { readFileSync } from 'node:fs';",
			"const input = readFileSync(0, 'utf8');",
			"const config = readFileSync(process.env.DOTENV_CONFIG_PATH, 'utf8');",
			"process.stdout.write(JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2), config, input }));",
			"process.stderr.write('fixture-stderr');",
			"process.exitCode = process.argv.includes('--help') ? 0 : 47;",
		].join("\n");
		await Promise.all([
			copyFile(new URL("nca.cmd", templates), shim),
			copyFile(new URL("launch.mjs", templates), join(app, "launch.mjs")),
			copyFile(process.execPath, join(app, "node.exe")), writeFile(join(bin, "..", "current.txt"), "fixture\r\n"),
			writeFile(join(app, ".env"), "NCA_FIXTURE=zip-inline\n"), writeFile(join(dist, "cli.js"), cli),
			writeFile(join(dist, "..", "package.json"), "{\"type\":\"module\"}\n"),
		]);

		const system: string = process.env["SystemRoot"] ?? "C:\\Windows";
		const command: string = join(system, "System32", "cmd.exe");
		const env: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: undefined,
			DOTENV_CONFIG_PATH: join(workspace, "wrong.env"), LOCALAPPDATA: root, NCA_LAUNCH_TEST_SHIM: shim };
		const input: string = "cli stdin 中文\n";
		/**
		 * 通过已安装的 cmd shim 调用启动器，项目路径始终独立传递
		 * @param args 由夹具控制的固定命令行参数
		 */
		function launch(args: string): SpawnSyncReturns<string> {
			const result: SpawnSyncReturns<string> = spawnSync(command, [
				"/d", "/s", "/c", `""%NCA_LAUNCH_TEST_SHIM%" ${args}"`,
			], { cwd: workspace, env, input, encoding: "utf8", windowsHide: true, windowsVerbatimArguments: true });
			assert.equal(result.error, undefined);
			return result;
		}

		const help: SpawnSyncReturns<string> = launch("--inline --help");
		assert.equal(help.status, 0, help.stderr);
		assert.deepEqual(JSON.parse(help.stdout), {
			cwd: workspace, args: ["--help"], config: "NCA_FIXTURE=zip-inline\n", input,
		});
		assert.equal(help.stderr, "fixture-stderr");
		const resume: SpawnSyncReturns<string> = launch("--inline resume \"id with spaces\"");
		assert.equal(resume.status, 47, resume.stderr);
		assert.deepEqual(JSON.parse(resume.stdout), {
			cwd: workspace, args: ["resume", "id with spaces"], config: "NCA_FIXTURE=zip-inline\n", input,
		});
		assert.equal(resume.stderr, "fixture-stderr");
		const normal: SpawnSyncReturns<string> = launch("--help");
		assert.equal(normal.status, 1);
		assert.match(normal.stderr, /Windows Terminal/u);
		assert.equal(normal.stdout, "");
	} finally {
		if (await realpath(root) === root) {
			await rm(root, { recursive: true, force: true, maxRetries: 3 });
		}
	}
}

void test("Windows ZIP 的 --inline 保留 cwd、参数、标准流和安装版配置", {
	skip: !windowsX64,
}, inlineWindowsLauncher);
