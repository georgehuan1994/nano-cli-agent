import type { TestEvent } from "node:test/reporters";
import { inspect } from "node:util";

/**
 * 只记录 node:test 验证过的真实用例，忽略标准输出、整个文件的退出和未执行项
 * @param source 父进程收到的测试事件
 */
export default async function* report(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
	for await (const event of source) {
		if (event.type === "test:pass") {
			const { file, line, name, skip, todo }: typeof event.data = event.data;
			if (file !== undefined && line !== undefined && skip === undefined && todo === undefined) {
				yield JSON.stringify([file, name]) + "\n";
			}
		} else if (event.type === "test:fail") {
			process.stderr.write(`${event.data.name} ${inspect(event.data.details.error)}\n`);
		}
	}
}
