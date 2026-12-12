import assert from "node:assert/strict";
import { createHash, type Hash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { TURN_ACTIVE_LIMIT_MS, TURN_REQUEST_LIMIT } from "../../agent/turnBudget.js";
import { grade } from "./grade.js";
import { profile, replay } from "./replay.js";
import { challenges, type ITarget, repository, type TChallenge, withTarget } from "./target.js";

/** 运行副本可以没有 .git，用实际源码和锁文件区分同一 HEAD 上的不同候选 */
function runnerDigest(): string {
	const hash: Hash = createHash("sha256");
	const src: string = join(repository, "src");
	for (const path of readdirSync(src, { recursive: true, encoding: "utf8" }).sort()) {
		if (path.endsWith(".ts") && !path.endsWith(".test.ts")) {
			hash.update(path.replaceAll("\\", "/")).update("\0").update(readFileSync(join(src, path)));
		}
	}

	return hash.update(readFileSync(join(repository, "pnpm-lock.yaml"))).digest("hex");
}

/**
 * 在新检出上运行同一套脚本，故障样本必须被指定断言拒绝，不能用环境错误充当反例
 * @param id 固定历史题
 * @param patch 经真实工具提交的离线候选
 * @param failure 仅反例提供必须命中的外部验收错误
 */
async function evaluate(id: TChallenge, patch: string, failure?: RegExp): Promise<void> {
	/**
	 * 固定先退出交互终端，再验收磁盘状态
	 * @param target 携带初始用户改动的独立检出
	 */
	async function run(target: ITarget): Promise<void> {
		await replay(target, challenges[id].prompt, patch);
		/** 仅将成品验收纳入预期失败范围 */
		function inspect(): void {
			grade(target, id);
		}

		if (failure === undefined) {
			inspect();
		} else {
			assert.throws(inspect, failure);
		}
	}

	await withTarget(challenges[id], run);
	process.stdout.write(JSON.stringify({
		id, patchSha256: createHash("sha256").update(patch).digest("hex"),
		result: failure === undefined ? "passed" : "rejected", reason: failure?.source,
	}) + "\n");
}

/**
 * 用正确样本和仅改变一个行为的错误样本校准，随后按需复验本地候选
 * @param args 历史题标识和可选的可信 applyPatch 文件
 */
async function main(args: string[]): Promise<void> {
	const [id, candidate]: string[] = args;
	assert.ok((id === "windows-version" || id === "session-title") && args.length <= 2,
		"用法为 run.ts windows-version|session-title [candidate.patch]");
	process.stdout.write(JSON.stringify({
		id, ...challenges[id], runnerSha256: runnerDigest(), node: process.version, profile, reasoningEffort: "none",
		maxRequests: TURN_REQUEST_LIMIT, activeMs: TURN_ACTIVE_LIMIT_MS, entry: "src/cli.ts", mode: "loopback",
	}) + "\n");
	const reference: string = readFileSync(new URL(`./${id}.patch`, import.meta.url), "utf8");
	await evaluate(id, reference);
	if (id === "windows-version") {
		const wrong: string = reference.replace("*** End Patch", [
			"*** Update File: scripts/windows-release/nca.cmd", "@@",
			"-set \"NANO_NCA_APP=%~dp0..\\versions\\%NANO_NCA_VERSION%\"",
			"+set \"NANO_NCA_APP=%~dp0..\\versions\\old\"", "*** End Patch",
		].join("\n"));
		await evaluate(id, wrong, /版本并非来自当前安装包/u);
	} else {
		const wrong: string = reference.replace("item.title.toLowerCase()", "item.title");
		await evaluate(id, wrong, /输入小写 b 后无法选中第二条 Beta 会话/u);
	}

	if (candidate !== undefined) {
		await evaluate(id, readFileSync(candidate, "utf8"));
	}
}

await main(process.argv.slice(2));
