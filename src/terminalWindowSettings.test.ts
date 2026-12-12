import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { SETTINGS_SCHEMA_VERSION } from "./settings.js";
import { type ITerminalWindowSize, parseTerminalWindowSize, TerminalWindowSettings } from "./terminalWindowSettings.js";

/** 验证设置编辑器接受常见分隔符并拒绝无效尺寸 */
function parsesWindowSize(): void {
	assert.deepEqual(parseTerminalWindowSize(" 100 × 30 "), { columns: 100, rows: 30 });
	assert.deepEqual(parseTerminalWindowSize("91x25"), { columns: 91, rows: 25 });
	assert.deepEqual(parseTerminalWindowSize("1X32767"), { columns: 1, rows: 32767 });
	for (const invalid of ["", "100", "100,30", "0x30", "-1x20", "80x23.5", "32768x23"]) {
		assert.equal(parseTerminalWindowSize(invalid), undefined, invalid);
	}
}

/** 验证缺失、损坏、自定义和还原状态都可供下一次启动读取 */
async function persistsWindowSize(): Promise<void> {
	const directory: string = await realpath(await mkdtemp(join(tmpdir(), "nca-window-size-")));
	try {
		const config: string = join(directory, ".nano-cli-agent");
		const path: string = join(config, "settings.json");
		const defaults: ITerminalWindowSize = { columns: 80, rows: 23 };
		const custom: ITerminalWindowSize = { columns: 110, rows: 34 };
		const settings: TerminalWindowSettings = new TerminalWindowSettings(path);
		assert.deepEqual(await settings.read(), defaults);
		await settings.reset();
		await settings.save(custom);
		assert.deepEqual(await new TerminalWindowSettings(path).read(), custom);
		assert.deepEqual(await readdir(config), ["settings.json"]);

		const invalidSettings: readonly string[] = [
			"{", "null", "{\"window\":{\"columns\":100,\"rows\":32}}",
			JSON.stringify({ schemaVersion: SETTINGS_SCHEMA_VERSION, window: { columns: 100 } }),
			JSON.stringify({ schemaVersion: SETTINGS_SCHEMA_VERSION, window: { columns: 100, rows: 0 } }),
		];
		for (const malformed of invalidSettings) {
			await writeFile(path, malformed, "utf8");
			assert.deepEqual(await settings.read(), defaults);
			await assert.rejects(settings.save(custom), /settings\.json/u);
			assert.equal(await readFile(path, "utf8"), malformed);
		}

		const user = {
			schemaVersion: SETTINGS_SCHEMA_VERSION, defaultProfile: "primary",
		} satisfies Record<string, unknown>;
		await writeFile(path, JSON.stringify(user), "utf8");
		await settings.save(custom);
		await settings.save({ columns: 120, rows: 36 });
		await assert.rejects(settings.save({ columns: -5, rows: 36 }), RangeError);
		assert.deepEqual(await new TerminalWindowSettings(path).read(), { columns: 120, rows: 36 });
		await settings.reset();
		assert.deepEqual(await new TerminalWindowSettings(path).read(), defaults);
		assert.deepEqual(await readdir(config), ["settings.json"]);
		assert.deepEqual(JSON.parse(await readFile(path, "utf8")), user);
	} finally {
		if (await realpath(directory) === directory) {
			await rm(directory, { recursive: true, force: true, maxRetries: 3 });
		}
	}
}

void test("parseTerminalWindowSize 读取列数和行数并拒绝越界和错误格式", parsesWindowSize);
void test("TerminalWindowSettings 保存、覆盖和恢复后供下一次启动读取", persistsWindowSize);
