import { z } from "zod";

import type { ISessionWorkspace } from "./workspace.js";

const textSchema: z.ZodString = z.string().trim().min(1).max(4_096);
const listSchema: z.ZodArray<z.ZodString> = z.array(textSchema).min(1).max(20);

const detailsFields = { goal: textSchema, steps: listSchema, acceptance: listSchema } satisfies z.ZodRawShape;
const questionFields = { prompt: textSchema, options: z.array(textSchema).max(8) } satisfies z.ZodRawShape;

export const planDetailsSchema: z.ZodObject<typeof detailsFields> = z.strictObject(detailsFields);
export const planQuestionSchema: z.ZodObject<typeof questionFields> = z.strictObject(questionFields);

export interface IPlanDetails {
	/** 用户希望解决的问题 */
	readonly goal: string;
	/** 可以顺序实施的步骤 */
	readonly steps: readonly string[];
	/** 可观察的验证结果 */
	readonly acceptance: readonly string[];
}

export interface IPlanProposal extends IPlanDetails {
	/** 按会话递增的计划版本 */
	readonly version: number;
	/** 探索开始时读取的工作区身份 */
	readonly workspace: ISessionWorkspace;
}

export interface IPlanQuestionInput {
	/** 模型需要用户澄清的问题 */
	readonly prompt: string;
	/** 用户可直接选择的答案，自由输入始终可用 */
	readonly options: readonly string[];
}

export interface IPlanQuestion extends IPlanQuestionInput {
	/** 待答卡在本会话中唯一的编号 */
	readonly id: string;
}

export interface IPlanAnswer {
	/** 只接收一次的待答卡编号 */
	readonly questionId: string;
	/** 由用户选择或自由输入的答案 */
	readonly text: string;
}

export interface IPlanState {
	/** 规划模式是否正在生效 */
	readonly active: boolean;
	/** 最近一次提案版本，退出或修订后仍递增 */
	readonly revision: number;
	/** 当前可审阅的提案 */
	readonly proposal?: IPlanProposal | undefined;
	/** 当前等待用户答复的问题 */
	readonly question?: IPlanQuestion | undefined;
	/** 已回答且仍需模型处理的答复 */
	readonly answer?: IPlanAnswer | undefined;
}

export type TPlanOutcome = {
	/** 在此次模型运行结束时发布提案 */
	readonly kind: "proposal";
	/** 模型提交的提案内容，版本由运行时生成 */
	readonly details: IPlanDetails;
} | {
	/** 在此次模型运行结束时等待用户回答 */
	readonly kind: "question";
	/** 模型请求澄清的问题和候选值 */
	readonly question: IPlanQuestionInput;
};

export const initialPlanState: IPlanState = { active: false, revision: 0 };
