import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** 构建 Linux x64 本地进程监督器 */
function buildLauncher() {
	if (process.platform !== "linux" || process.arch !== "x64") {
		return;
	}

	const output = fileURLToPath(new URL("../dist/native/", import.meta.url));
	const source = fileURLToPath(new URL("../native/linux/launcher.c", import.meta.url));
	mkdirSync(output, { recursive: true });
	const result = spawnSync(process.env.CC || "cc", [
		"-std=c17", "-O2", "-Wall", "-Wextra", "-Werror", "-D_FORTIFY_SOURCE=2",
		"-fstack-protector-strong", "-Wl,-z,relro,-z,now", "-o", join(output, "nano-linux-launcher"), source,
	], { stdio: "inherit" });

	if (result.error !== undefined || result.status !== 0) {
		throw new Error("无法构建 Linux x64 监督器，请检查 C 编译器及 Linux 开发头文件。", { cause: result.error });
	}
}

buildLauncher();
