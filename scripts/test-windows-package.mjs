import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync,
	rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

import { install as installWindowsBundle } from "./windows-release/install.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));

/**
 * 以命令的退出状态决定是否继续安装和验收
 * @param command 实际可执行程序
 * @param args 程序参数
 * @param cwd 执行目录
 * @param env 子进程环境
 */
function run(command, args, cwd, env = process.env) {
	const result = spawnSync(command, args, { cwd, env, stdio: "inherit", windowsHide: true });
	if (result.error !== undefined || result.status !== 0) {
		throw new Error(`${command} ${args.join(" ")} 执行失败，退出码 ${result.status}`, { cause: result.error });
	}
}

/**
 * 使用当前 pnpm 脚本记录的实际入口，避免通过 Windows shell 拼接命令
 * @param cwd 执行目录
 * @param args pnpm 子命令和参数
 */
function pnpm(cwd, args) {
	const executable = process.env.npm_execpath;
	if (executable === undefined) {
		throw new Error("请从项目运行 pnpm test:package:windows");
	}

	if (executable.endsWith(".exe")) {
		run(executable, args, cwd);
	} else {
		run(process.execPath, [executable, ...args], cwd);
	}
}

/** 报告运行令牌的 Administrators 组状态，普通账户验收拒绝管理员及其过滤令牌 */
function checkWindowsAccount() {
	const windows = process.env.SystemRoot ?? "C:\\Windows";
	const result = spawnSync(join(windows, "System32", "whoami.exe"), ["/groups", "/fo", "csv", "/nh"], {
		encoding: "utf8", windowsHide: true,
	});
	if (result.error !== undefined || result.status !== 0) {
		throw new Error("无法检查 Windows 测试账户的组信息", { cause: result.error });
	}

	if (result.stdout.includes("S-1-5-32-544")) {
		if (process.argv.includes("--require-standard-account")) {
			throw new Error("普通账户验收要求运行者不属于 Administrators 组");
		}

		process.stdout.write("当前运行者属于 Administrators 组，本次结果仅用于 Windows 功能验证。\n");
	} else {
		process.stdout.write("当前运行者不属于 Administrators 组。\n");
	}
}

/** 创建只用于离线测试诊断的用户模型配置 */
function doctorFixtureSettings() {
	return {
		schemaVersion: 2,
		defaultProfile: "doctor-fixture",
		providers: {
			fixture: {
				name: "Fixture", type: "openai-compatible", apiType: "chat-completions",
				baseURL: "http://127.0.0.1:1/v1", apiKey: "doctor-fixture-key",
				models: {
					"doctor-fixture": { id: "doctor-fixture", name: "doctor-fixture", toolCalling: true },
					"doctor-alternate": { id: "doctor-alternate", name: "doctor-alternate", toolCalling: true },
				},
			},
		},
	};
}

/**
 * 让 ZIP 的 JS 启动器在调用终端直接运行独立诊断
 * @param node 已独立复制的安装产物 Node 运行时
 * @param install 包含实际已安装 npm 产物的目录
 * @param fixture 两个入口共用的临时调用目录
 */
function verifyZipDoctor(node, install, fixture) {
	const launcher = join(install, "launch.mjs");
	const workspace = join(fixture, "doctor 工作区");
	const config = join(fixture, ".nano-cli-agent");
	copyFileSync(join(repo, "scripts", "windows-release", "launch.mjs"), launcher);
	mkdirSync(workspace);
	mkdirSync(config);
	writeFileSync(join(config, "settings.json"), JSON.stringify(doctorFixtureSettings()));
	const env = {
		...process.env, USERPROFILE: fixture, TEMP: fixture, TMP: fixture,
	};
	delete env.NCA_PROFILE;
	const result = spawnSync(node, [launcher, "-C", basename(workspace), "doctor"], {
		cwd: fixture, env, encoding: "utf8", windowsHide: true,
	});
	assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
	assert.match(result.stdout, /文件读取.*doctor 工作区/u);
	assert.match(result.stdout, /模型配置 · doctor-fixture/u);
	assert.match(result.stdout, /已跳过.*网关连通性/u);
}

/**
 * 用临时用户目录验收 ZIP 安装的配置创建、升级和失败回滚
 * @param node 已独立复制的安装产物 Node 运行时
 * @param bundle 与 Windows ZIP 结构相同的临时目录
 * @param fixture 不访问真实用户配置的夹具目录
 */
async function verifyWindowsInstaller(node, bundle, fixture) {
	const home = join(fixture, "installer-profile", ".nano-cli-agent");
	const root = join(home, "install");
	const settings = join(home, "settings.json");
	const current = join(root, "current.txt");
	const versions = join(root, "versions");
	copyFileSync(node, join(bundle, "app", "node.exe"));
	copyFileSync(join(repo, "scripts", "windows-release", "nca.cmd"), join(bundle, "nca.cmd"));

	/** 以空操作替换当前用户的 PATH 注册 */
	function skipUserPath() {}

	await installWindowsBundle(bundle, root, skipUserPath);
	const sample = readFileSync(join(repo, ".nca", "settings.example.json"), "utf8");
	assert.deepEqual(JSON.parse(readFileSync(settings, "utf8")), JSON.parse(sample));
	const previous = readFileSync(current, "utf8");

	const legacy = doctorFixtureSettings();
	legacy.schemaVersion = 1;
	const { apiKey, models } = legacy.providers.fixture;
	const alternateKey = "doctor-alternate-fixture-key";
	delete legacy.providers.fixture.apiKey;
	models["doctor-fixture"].apiKey = apiKey;
	models["doctor-alternate"].apiKey = alternateKey;
	const conflictingText = `${JSON.stringify(legacy, undefined, "  ")}\n`;
	writeFileSync(settings, conflictingText);

	/**
	 * 确认不同模型密钥会阻止安装，诊断只引用网关
	 * @param error 旧模型凭据冲突诊断
	 */
	function reportsCredentialConflict(error) {
		assert.ok(error instanceof Error);
		assert.match(error.message, /fixture/u);
		assert.match(error.message, /API Key|凭据/u);
		assert.match(error.message, /拆分|统一/u);
		assert.ok(!error.message.includes(apiKey) && !error.message.includes(alternateKey));
		return true;
	}

	await assert.rejects(installWindowsBundle(bundle, root, skipUserPath), reportsCredentialConflict);
	assert.equal(readFileSync(settings, "utf8"), conflictingText);
	assert.equal(readFileSync(current, "utf8"), previous);
	assert.equal(readdirSync(versions).length, 1);

	models["doctor-alternate"].apiKey = apiKey;
	const legacyText = `${JSON.stringify(legacy, undefined, "  ")}\n`;
	writeFileSync(settings, legacyText);

	/** 模拟 PATH 注册失败 */
	function failUserPath() {
		throw new Error("fixture PATH registration failed");
	}

	await assert.rejects(installWindowsBundle(bundle, root, failUserPath), /fixture PATH registration failed/u);
	assert.equal(readFileSync(settings, "utf8"), legacyText);
	assert.equal(readFileSync(current, "utf8"), previous);
	assert.equal(readdirSync(versions).length, 1);

	await installWindowsBundle(bundle, root, skipUserPath);
	assert.notEqual(readFileSync(current, "utf8"), previous);
	const upgraded = readFileSync(settings, "utf8");
	assert.deepEqual(JSON.parse(upgraded), doctorFixtureSettings());
	await installWindowsBundle(bundle, root, skipUserPath);
	assert.equal(readFileSync(settings, "utf8"), upgraded);
}

/** 在独立目录安装常规打包产物，从 pnpm 生成的命令驱动真实 Windows 终端 */
async function verifyPackage() {
	if (process.platform !== "win32" || process.arch !== "x64") {
		throw new Error("安装包端到端验收需要 Windows x64");
	}

	checkWindowsAccount();
	const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
	pnpm(repo, ["build"]);
	// 使用调用者可写的真实临时目录，让安装入口和独立宿主访问同一位置
	const base = realpathSync.native(tmpdir());
	const fixture = mkdtempSync(join(base, ".nano-package-e2e-"));
	try {
		pnpm(repo, ["pack", "--pack-destination", fixture]);
		const bundle = join(fixture, "bundle");
		const install = join(bundle, "app");
		mkdirSync(install, { recursive: true });
		writeFileSync(join(install, "package.json"), `${JSON.stringify({
			name: "nano-package-e2e", private: true, packageManager: manifest.packageManager,
			devEngines: { runtime: { name: "node", version: process.versions.node, onFail: "download" } },
		}, null, "\t")}\n`, "utf8");
		// 与 ZIP 一样安装常规目录，避免 Low 运行时创建不易解析的 junction 及继承存储区的 NTFS 属性
		const config = readFileSync(join(repo, "pnpm-workspace.yaml"), "utf8").trimEnd();
		writeFileSync(join(install, "pnpm-workspace.yaml"), `${config}\nnodeLinker: hoisted\npackageImportMethod: copy\n`, "utf8");
		pnpm(install, ["add", join(fixture, `${manifest.name}-${manifest.version}.tgz`)]);
		const installed = join(install, "node_modules", manifest.name);
		assert.equal(readFileSync(join(installed, ".nca", "settings.example.json"), "utf8"),
			readFileSync(join(repo, ".nca", "settings.example.json"), "utf8"));
		assert.equal(existsSync(join(installed, ".nca", "settings.json")), false);
		assert.equal(existsSync(join(installed, ".env")), false);
		for (const dataset of ["shell-tools.json", "agent-multiturn.json"]) {
			const cases = JSON.parse(readFileSync(join(installed, "evals", "data", dataset), "utf8"));
			if (!Array.isArray(cases) || cases.length === 0) {
				throw new Error(`安装包缺少有效的评估数据 ${dataset}`);
			}
		}

		const bin = join(install, "node_modules", ".bin");
		const node = join(bin, "node.exe");
		const isolatedNode = join(bin, "node-isolated.exe");
		// pnpm 运行时入口可能仍与缓存硬链接，复制到验收安装自己的 NTFS 文件对象
		copyFileSync(node, isolatedNode, constants.COPYFILE_EXCL);
		unlinkSync(node);
		renameSync(isolatedNode, node);
		verifyZipDoctor(node, install, fixture);
		await verifyWindowsInstaller(node, bundle, fixture);
		run(node, [
			"--experimental-ffi", "--import", import.meta.resolve("tsx"),
			"--test", join(repo, "src", "ui", "terminal.integration.test.ts"),
		], fixture, {
			...process.env, TEMP: fixture, TMP: fixture,
			NANO_WINDOWS_PACKAGE_E2E_BIN: join(bin, `${manifest.name}.cmd`),
		});
	} finally {
		// 只回收本次创建且真实位置仍位于临时目录内的夹具
		if (realpathSync.native(fixture) === fixture) {
			rmSync(fixture, { recursive: true, force: true, maxRetries: 3 });
		}
	}
}

await verifyPackage();
