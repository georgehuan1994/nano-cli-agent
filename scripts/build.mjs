import { repo, run } from "./release-common.mjs";

/** 使用启动 pnpm 的 Node 构建 TypeScript 和原生监督器 */
function build() {
	const steps = [
		["scripts/clean-dist.mjs"],
		["node_modules/typescript/bin/tsc", "-p", "tsconfig.build.json"],
		["scripts/build-windows-launcher.mjs"],
		["scripts/build-linux-launcher.mjs"],
	];
	// Windows 工作区的 Node 硬链接可能带有 Low 标签，子步骤沿用构建入口的 Node
	for (const args of steps) {
		run(process.execPath, args, repo, process.env, "inherit");
	}
}

build();
