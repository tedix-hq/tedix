import * as z from "zod";
import { ClefQuestionIdSchema } from "./agent-turn-triage";
import { AgentTurnTriageModelSchema } from "./agent-turn-triage-models";

/**
 * One yes/no check of the auto-send delivery gate. Clef scores it over the
 * agent's message and the drafted reply; the check passes when the
 * probability is ≥ `autoWhen.gte` or ≤ `autoWhen.lte`.
 */
export const AgentReplyDeliveryGateQuestionSchema = z.strictObject({
	id: ClefQuestionIdSchema.describe(
		"Stable check id; the key under which the probability is recorded",
	),
	instructions: z
		.string()
		.trim()
		.min(1)
		.max(2000)
		.describe(
			"The yes/no question the model answers about the agent message and the drafted reply",
		),
	autoWhen: z
		.union([
			z.strictObject({
				gte: z
					.number()
					.min(0)
					.max(1)
					.describe("Passes when the probability is ≥ gte"),
			}),
			z.strictObject({
				lte: z
					.number()
					.min(0)
					.max(1)
					.describe("Passes when the probability is ≤ lte"),
			}),
		])
		.describe("The pass condition; every check must pass for `auto`"),
});
export type AgentReplyDeliveryGateQuestion = z.infer<
	typeof AgentReplyDeliveryGateQuestionSchema
>;

/**
 * Independent Clef review of a draft before it may be sent without review.
 * Reached only after every other autoSend guardrail holds; a failed check, a
 * model error, or a timeout delivers `review` (fail closed).
 */
export const AgentReplyDeliveryGatePolicySchema = z.strictObject({
	model: AgentTurnTriageModelSchema,
	questions: z
		.array(AgentReplyDeliveryGateQuestionSchema)
		.min(1)
		.max(16)
		.refine(
			(questions) =>
				new Set(questions.map((question) => question.id)).size ===
				questions.length,
			{ message: "Check ids must be unique" },
		),
});
export type AgentReplyDeliveryGatePolicy = z.infer<
	typeof AgentReplyDeliveryGatePolicySchema
>;

/** The stored audit of one delivery-gate evaluation. */
export const AgentReplyDeliveryGateResultSchema = z.object({
	learningReceipt: z
		.object({
			approvalReason: z.string().optional(),
			classId: z.string(),
			unchanged: z.number().int(),
			threshold: z.number().int(),
			sampled: z.boolean(),
			evidenceIds: z.array(z.string()),
		})
		.optional(),
	status: z
		.enum(["pass", "fail", "unavailable"])
		.describe(
			"`pass`: every check passed; `fail`: at least one did not; `unavailable`: the model failed or timed out (delivered `review`)",
		),
	model: z.string(),
	checks: z.array(
		z.object({
			id: z.string(),
			p: z.number().min(0).max(1),
			pass: z.boolean(),
		}),
	),
	latencyMs: z.number().min(0),
});
export type AgentReplyDeliveryGateResult = z.infer<
	typeof AgentReplyDeliveryGateResultSchema
>;
