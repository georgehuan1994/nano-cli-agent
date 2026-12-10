import {
	chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync,
	renameSync, rmSync,
} from "node:fs";
import { join } from "node:path";

import { pnpm, releaseEnvironment, repo, run, stageDependencies } from "./release-common.mjs";

const templates = join(repo, "scripts", "linux-release");

/**
 * 核对发布环境和 Node 运行时
 * @param version 项目 Node 的版本号
 */
function checkRuntime(version) {
	const [major, minor] = version.split(".").map(Number);
	if (process.platform !== "linux" || process.arch !== "x64" || major !== 26 || minor < 4
		|| process.report.getReport().header.glibcVersionRuntime !== "2.41") {
		throw new Error("请在 glibc 2.41 的 Linux x64 上使用项目的 Node 26.4 或更新的 26.x");
	}
}

/**
 * 构建 Linux 运行包，按调用方式执行安装或生成 tar.gz
 * @param runtime 随包 Node 的路径和版本
 * @param installAfterBuild 是否直接安装构建产物
 */
export function buildRelease(runtime, installAfterBuild) {
	checkRuntime(runtime.version);
	const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
	const output = join(repo, "release");
	mkdirSync(output, { recursive: true });
	if (lstatSync(output).isSymbolicLink() || realpathSync(output) !== output) {
		throw new Error(`无法使用发布目录 ${output}`);
	}

	const name = `${manifest.name}-${manifest.version}-linux-x64.tar.gz`;
	const stage = mkdtempSync(join(output, ".staging-"));
	const env = releaseEnvironment();
	try {
		pnpm(repo, ["build"], env);
		const bundle = join(stage, "bundle");
		const app = join(bundle, "app");
		mkdirSync(app, { recursive: true });
		pnpm(repo, ["pack", "--pack-destination", stage], env);
		stageDependencies(app, env);
		rmSync(join(app, "node_modules", ".bin"), { recursive: true, force: true });
		const packageRoot = join(app, "node_modules", manifest.name);
		mkdirSync(packageRoot);
		run("tar", ["-xf", join(stage, `${manifest.name}-${manifest.version}.tgz`), "--strip-components=1",
			"-C", packageRoot], stage, env);

		const node = join(app, "node");
		copyFileSync(runtime.executable, node);
		chmodSync(node, 0o755);
		for (const file of ["install.sh", "install.mjs", "nca"]) {
			copyFileSync(join(templates, file), join(bundle, file));
		}
		for (const file of ["install.sh", "nca"]) {
			chmodSync(join(bundle, file), 0o755);
		}

		copyFileSync(join(templates, "launch.mjs"), join(app, "launch.mjs"));
		copyFileSync(join(repo, ".env.example"), join(bundle, ".env.example"));
		for (const entry of readdirSync(bundle, { recursive: true, withFileTypes: true })) {
			if (entry.isSymbolicLink() || (entry.name.startsWith(".env") && entry.name !== ".env.example")) {
				throw new Error(`发布包包含不受支持的文件 ${join(entry.parentPath, entry.name)}`);
			}
		}

		const launcher = join(packageRoot, "dist", "native", "nano-linux-launcher");
		// pnpm pack 规范化权限，外层 tar 需要保留 Linux 监督器的执行位
		chmodSync(launcher, 0o755);
		run(launcher, ["--version"], app, env);
		run(node, ["--experimental-ffi", "--input-type=module", "-e", "await import('@opentui/core')"], app, env);
		run(node, [join(app, "launch.mjs"), "--help"], app, env);
		if (installAfterBuild) {
			// 验证成功后直接安装暂存目录中的运行包，省去归档和解压
			run(node, [join(bundle, "install.mjs")], bundle, env, "inherit");
			return;
		}

		const archive = join(stage, name);
		run("tar", ["-czf", archive, "-C", bundle, "install.sh", "install.mjs", "nca", ".env.example", "app"], stage, env);
		renameSync(archive, join(output, name));
		console.log(`发布包已生成 ${join(output, name)}`);
	} finally {
		if (realpathSync(stage) === stage) {
			rmSync(stage, { recursive: true, force: true });
		}
	}
}
