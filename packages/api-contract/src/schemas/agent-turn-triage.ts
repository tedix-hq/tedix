/**
 * Urgency triage of agent turns.
 *
 * An agent's final message to its operator is scored by a Workers AI Clef
 * decision model against an organization-configurable set of yes/no
 * questions. A turn is urgent (`now`) when any question's probability reaches
 * that question's `urgentWhen.gte` threshold; otherwise it can wait (`later`).
 *
 * The question set is configuration, not code: a stored policy row wins, and
 * a missing row uses validated installation defaults published in D1.
 * Nothing about the triaged text is persisted.
 */

import * as z from "zod";

/** Clef question ids: letters, digits, `_`, `.`, `-`; at most 100 chars. */
export const ClefQuestionIdSchema = z
	.string()
	.min(1)
	.max(100)
	.regex(/^[A-Za-z0-9_.-]+$/, "Use letters, digits, '_', '.', or '-'");

export const AgentTurnTriageQuestionSchema = z.strictObject({
	id: ClefQuestionIdSchema.describe(
		"Stable label id; the key under which the probability is reported",
	),
	instructions: z
		.string()
		.trim()
		.min(1)
		.max(2000)
		.describe("The yes/no question the model answers about the agent turn"),
	urgentWhen: z.strictObject({
		gte: z
			.number()
			.min(0)
			.max(1)
			.describe("The turn is urgent when this label's probability is ≥ gte"),
	}),
});
export type AgentTurnTriageQuestion = z.infer<
	typeof AgentTurnTriageQuestionSchema
>;

/**
 * Whether a captured agent turn needs its user, stored by the server on the
 * question as `metadata.attention`. `fyi`: the turn asks nothing of the user
 * (a status update); it is acknowledged for them and never counts as needing
 * them. `needs_you`: the turn asks for a decision, fact, approval or action
 * only the user can give; `need` says what in one plain line (null when the
 * model could not write it).
 */
export const AGENT_TURN_ATTENTION_KINDS = ["needs_you", "fyi"] as const;
export const AgentTurnAttentionKindSchema = z.enum(AGENT_TURN_ATTENTION_KINDS);
export type AgentTurnAttentionKind = z.infer<
	typeof AgentTurnAttentionKindSchema
>;
export const AgentTurnAttentionSchema = z.object({
	kind: AgentTurnAttentionKindSchema,
	need: z
		.string()
		.max(240)
		.nullable()
		.describe("What is needed from the user, in one plain line"),
	asks: z
		.number()
		.min(0)
		.max(1)
		.nullable()
		.describe("Probability that the turn asks the user for something"),
	decidedAt: z.string(),
});
export type AgentTurnAttention = z.infer<typeof AgentTurnAttentionSchema>;

export const TriageAgentTurnInputSchema = z.object({
	text: z
		.string()
		.min(1)
		.max(20_000)
		.describe("The agent's final message to its operator"),
});

/**
 * SHARED CONTRACT — consumed by the runtime and OS surfaces. Do not change
 * its shape without updating every consumer.
 */
export const TriageResultSchema = z.object({
	status: z
		.enum(["ok", "unavailable"])
		.describe(
			"`unavailable` when the model failed or timed out (or triage is disabled); urgency is then `later`",
		),
	urgency: z.enum(["now", "later"]),
	attentionKind: z
		.lazy(() => AgentTurnAttentionKindSchema)
		.optional()
		.describe(
			"Server attention verdict using the configured ask threshold; FYI turns do not create a decision-capture question",
		),
	labels: z
		.record(z.string(), z.number().min(0).max(1))
		.describe("Probability per policy question id"),
	urgentLabels: z
		.array(z.string())
		.describe("Question ids whose probability reached urgentWhen.gte"),
	model: z.string(),
	policyVersion: z.number().int(),
	latencyMs: z.number().min(0),
});
export type TriageResult = z.infer<typeof TriageResultSchema>;

export const RetriageAgentTurnQuestionsInputSchema = z.strictObject({
	apply: z
		.boolean()
		.default(false)
		.describe(
			"false previews the verdicts; true stores them and expires the updates",
		),
	limit: z
		.number()
		.int()
		.min(1)
		.max(50)
		.default(25)
		.describe("At most this many of the caller's open questions, newest first"),
});

export const RetriageAgentTurnQuestionsResultSchema = z.object({
	scanned: z.number().int().min(0),
	needsYou: z.number().int().min(0),
	updates: z.number().int().min(0),
	unavailable: z
		.number()
		.int()
		.min(0)
		.describe("Questions the model could not judge; left unchanged"),
	expired: z
		.number()
		.int()
		.min(0)
		.describe("Updates closed by expiring them (only with apply)"),
	items: z.array(
		z.object({
			requestId: z.uuid(),
			kind: AgentTurnAttentionKindSchema.nullable(),
			need: z.string().nullable(),
			expired: z.boolean(),
		}),
	),
});
