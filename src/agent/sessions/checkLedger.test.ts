import assert from "node:assert/strict";
import { test } from "node:test";

import type { ILaunchRequest } from "../execution/types.js";
import { CheckLedger, type TCheckStart } from "./checkLedger.js";
import { jobReport, modelStart } from "./eventFixtures.js";
import { SessionEventOrder, type TSessionEventData } from "./events.js";
import { type TVerificationCheck, type TVerificationVersion, verificationCommand } from "./verification.js";

const root: string = process.cwd();
const check: TVerificationCheck = { checkId: "C1", kind: "diff", files: ["picker.js"], purpose: "核对空白" };
const version: TVerificationVersion = { root, scope: "c".repeat(64), digest: "d".repeat(64), complete: true };
const command: string = verificationCommand(check);
const request: ILaunchRequest = {
	workspaceRoot: root, cwd: root, description: "检查", action: { kind: "command", command },
	scope: "workspace", inputMode: "none",
};
const start: TCheckStart = { type: "check.started", turnId: "T1", operationId: "J1", check, command,
	before: version, phase: "verify" };

/** 验收项不能借用探索命令的退出码，缺少结算不能交回成功 */
function enforceIdentity(): void {
	const order: SessionEventOrder = new SessionEventOrder();
	order.record(modelStart("T1", "请检查修改"));
	order.record(start);
	assert.throws(order.record.bind(order, start), /操作编号/u);
	const intent: Extract<TSessionEventData, { type: "operation.started" }> = {
		type: "operation.started", turnId: "T1", operationId: "J1", target: { tool: "execCommand", request },
	};
	assert.throws(order.record.bind(order, { ...intent, target: { tool: "execCommand", request: {
		...request, action: { kind: "command", command: "echo OK" },
	} } }), /实际命令/u);
	order.record(intent);
	const end: TSessionEventData = { type: "check.finished", turnId: "T1", operationId: "J1", after: version };
	assert.throws(order.record.bind(order, end), /执行记录/u);
	order.record({ type: "job.finished", turnId: "T1", operationId: "J1", result: jobReport(request, "job", 0) });
	order.record(end);
	assert.throws(order.record.bind(order, end), /执行记录/u);
}

/** 故意让旧 J1 更晚成功，最新一次已失败的 J2 仍保留其独立身份 */
function lateSettlement(): void {
	const ledger: CheckLedger = new CheckLedger([]);
	ledger.record({ type: "job.finished", turnId: "T0", operationId: "query", result: jobReport(request, "Q", 0) });
	assert.deepEqual(ledger.lines(), []);
	assert.deepEqual(ledger.summaries(), []);
	ledger.record({ ...start, phase: "baseline", operationId: "before" });
	assert.deepEqual(ledger.summaries(), []);
	ledger.record(start);
	ledger.record({ type: "operation.finished", turnId: "T1", operationId: "J1", result: jobReport(request, "one") });
	assert.match(ledger.lines("T1").join("\n"), /运行中/u);
	assert.equal(ledger.summaries("T1")[0]?.state, "running");
	assert.equal(ledger.summaries()[0]?.state, "unverified");
	const next: TVerificationVersion = { ...version, digest: "e".repeat(64) };
	ledger.record({ ...start, turnId: "T2", phase: "rerun", operationId: "J2", before: next });
	ledger.record({ type: "job.finished", turnId: "T2", operationId: "J2", result: jobReport(request, "two", 1) });
	ledger.record({ type: "check.finished", turnId: "T2", operationId: "J2", after: next });
	const rows: string[] = ledger.lines();
	assert.match(rows[0] ?? "", /失败.*#J2/u);
	ledger.record({ type: "job.finished", turnId: "T1", operationId: "J1", result: jobReport(request, "one", 0) });
	ledger.record({ type: "check.finished", turnId: "T1", operationId: "J1", after: version });
	assert.deepEqual(ledger.lines(), rows);
	assert.deepEqual(ledger.summaries(), [{ turnId: "T2", operationId: "J2", state: "failed" }]);
}

void test("SessionEventOrder 拒绝复用 operationId、伪造命令和无收据验收", enforceIdentity);
void test("CheckLedger 不采信探索命令，J1 晚到成功不会覆盖新版本 J2 失败", lateSettlement);
