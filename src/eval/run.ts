import { readFileSync } from "node:fs";

import type { LanguageModel } from "ai";
import { z } from "zod";

import { selectTools } from "./tools/execute.js";
import { type TEvalToolName, toolNames } from "./tools/registry.js";

export type TEvalSuite = "file-tools" | "shell-tools";

type TEvalTarget =
	| { category: "golden"; expectedTools: TEvalToolName[] }
	| { category: "secondary"; expectedTools: TEvalToolName[] }
	| { category: "negative"; forbiddenTools: TEvalToolName[] };

interface IEvalCase {
	data: { prompt: string; tools: TEvalToolName[] };
	target: TEvalTarget;
	metadata: { description: string };
}

const toolNameSchema: z.ZodType<TEvalToolName> = z.enum(toolNames);
const casesSchema: z.ZodType<IEvalCase[]> = z
	.array(
		z.object({
			data: z.object({ prompt: z.string().min(1), tools: z.array(toolNameSchema).min(1) }),
			target: z.discriminatedUnion("category", [
				z.object({ category: z.enum(["golden", "secondary"]), expectedTools: z.array(toolNameSchema).min(1) }),
				z.object({ category: z.literal("negative"), forbiddenTools: z.array(toolNameSchema).min(1) }),
			]),
			metadata: z.object({ description: z.string().min(1) }),
		}),
	)
	.min(1);

function scoreSelection(target: TEvalTarget, selected: ReadonlySet<string>): number {
	if (target.category === "negative") {
		return target.forbiddenTools.some((name): boolean => selected.has(name)) ? 0 : 1;
	}

	const expected: Set<TEvalToolName> = new Set(target.expectedTools);
	const matches: number = [...expected].filter((name): boolean => selected.has(name)).length;
	if (target.category === "golden") {
		return Number(matches === expected.size);
	}

	return (2 * matches) / (selected.size + expected.size);
}

export async function runSuite(suite: TEvalSuite, model: LanguageModel): Promise<void> {
	const dataset: unknown = JSON.parse(readFileSync(new URL(`../../evals/data/${suite}.json`, import.meta.url), "utf8"));
	const cases: IEvalCase[] = casesSchema.parse(dataset);
	let total: number = 0;
	process.stdout.write(`\n${suite}\n`);
	for (const { data, target, metadata } of cases) {
		const selected: Set<string> = await selectTools(model, data.prompt, data.tools);
		const score: number = scoreSelection(target, selected);
		total += score;
		const selection: string = selected.size === 0 ? "无" : [...selected].join(", ");
		process.stdout.write(`[${target.category}] ${score.toFixed(2)} ${metadata.description} 选择：${selection}\n`);
	}

	process.stdout.write(`平均分：${(total / cases.length).toFixed(2)}（${String(cases.length)} 条）\n`);
}
