import type { TestEvent } from "node:test/reporters";

/**
 * 仅输出独立测试进程的真实用例事件，屏蔽测试文件自己打印的摘要和 TAP
 * @param source Node 测试执行器交给 reporter 的事件流
 */
export default async function* report(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
	let count: number = 0;
	for await (const event of source) {
		if (event.type !== "test:pass" && event.type !== "test:fail") {
			continue;
		}

		const { file, line, column, name, skip, todo, details }: typeof event.data = event.data;
		// 空文件也可能由 Node 上报为一次成功，不能将文件级结算当作实际断言
		if (file === undefined || line === undefined || details.type === "suite") {
			continue;
		}

		const state: string = skip !== undefined || todo !== undefined ? "skipped" :
			event.type === "test:pass" ? "passed" : "failed";
		const message: string | undefined = state === "failed" && event.type === "test:fail"
			? event.data.details.error.message.slice(0, 512) : undefined;
		yield JSON.stringify({ file, line, column: column ?? 1, name, state, message }) + "\n";
		count++;
	}

	yield JSON.stringify({ collected: count }) + "\n";
}
