import assert from "node:assert/strict";
import { ChildProcess, type SpawnOptions } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import type * as settingsEditor from "./settingsEditor.js";

interface IEditorLaunch {
	/** 已验证位置的编辑器路径 */
	readonly executable: string;
	/** 文件名按单独参数传入 */
	readonly args: readonly string[];
	/** 启动方式和已清理的环境 */
	readonly options: SpawnOptions;
}

/**
 * 在文件损坏时仍向可信编辑器传入确切路径，并阻止凭据环境与工作树中的程序参与启动
 * @param context 用于隔离子进程并清理临时文件
 */
async function openMalformedUserSettings(context: TestContext): Promise<void> {
	const fixture: string = await realpath(await mkdtemp(join(tmpdir(), "nca-settings-editor-")));
	const workspace: string = join(fixture, "repository");
	const repoBin: string = join(workspace, "bin");
	const userBin: string = join(fixture, "editor");
	const filename: string = process.platform === "win32" ? "Code.exe" : "code";
	const trusted: string = join(userBin, filename);
	const settings: string = join(fixture, "user configuration.json");
	const startPath: string | undefined = process.env["PATH"];
	const startKey: string | undefined = process.env["OPENAI_API_KEY"];
	const launches: IEditorLaunch[] = [];
	/** 还原本进程中测试覆盖的环境并删除夹具 */
	async function cleanup(): Promise<void> {
		if (startPath === undefined) {
			delete process.env["PATH"];
		} else {
			process.env["PATH"] = startPath;
		}

		if (startKey === undefined) {
			delete process.env["OPENAI_API_KEY"];
		} else {
			process.env["OPENAI_API_KEY"] = startKey;
		}

		await rm(fixture, { recursive: true, force: true });
	}

	/**
	 * 捕获真实启动参数，不启动夹具中的应用或桌面编辑器
	 * @param executable 实现选出的编辑器地址
	 * @param args 传入子进程的独立参数
	 * @param options 进程的工作目录及环境变量
	 */
	function spawnEditor(executable: string, args: readonly string[], options: SpawnOptions): ChildProcess {
		launches.push({ executable, args, options });
		const child: ChildProcess = new ChildProcess();
		/** 模拟编辑器已启动 */
		function started(): void {
			child.emit("spawn");
		}

		queueMicrotask(started);
		return child;
	}

	context.after(cleanup);
	await mkdir(join(workspace, ".git"), { recursive: true });
	await mkdir(repoBin);
	await mkdir(userBin);
	await writeFile(join(repoBin, filename), "workspace fixture", { mode: 0o700 });
	await writeFile(trusted, "editor fixture", { mode: 0o700 });
	process.env["PATH"] = [repoBin, userBin].join(delimiter);
	process.env["OPENAI_API_KEY"] = "fixture-key-editor-must-not-read";
	context.mock.module("node:child_process", { exports: { spawn: spawnEditor } });
	const { openUserSettingsInEditor }: typeof settingsEditor = await import("./settingsEditor.js");
	await assert.rejects(openUserSettingsInEditor(settings, workspace), /文件尚未创建/u);
	assert.equal(launches.length, 0);
	await writeFile(settings, "{intentional invalid JSON");
	assert.match(await openUserSettingsInEditor(settings, workspace), /VS Code/u);
	assert.equal(launches.length, 1);
	const launch: IEditorLaunch | undefined = launches[0];
	assert.ok(launch);
	assert.equal(launch.executable, await realpath(trusted));
	assert.deepEqual(launch.args, [settings]);
	assert.equal(launch.options.cwd, dirname(settings));
	assert.equal(launch.options.env?.["OPENAI_API_KEY"], undefined);
}

void test("打开损坏 settings.json 时向可信 VS Code 传入完整路径和清理后的环境", openMalformedUserSettings);
