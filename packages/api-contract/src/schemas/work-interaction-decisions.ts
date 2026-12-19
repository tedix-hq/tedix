import * as z from "zod";
import { AgentReplyDeliveryGateResultSchema } from "./agent-reply-delivery-gate";

/** An agent session's captured turn; its one-line need is triaged server-side. */
export const DECISION_CAPTURE_SCHEMA = "tedix.decision-capture.v1";

export const LastRelatedDecisionSchema = z.strictObject({
	requestId: z.uuid(),
	subject: z.string(),
	body: z.string(),
	decidedAt: z.iso.datetime(),
});

/**
 * A tedi-drafted reply proposal for an open, non-urgent decision-capture
 * question. A draft never answers the question: the target user answers
 * through `respond_to_work_interaction` and, when the answer started from a
 * draft, cites it in response metadata as {@link WorkInteractionDraftAnswerMetadataSchema}.
 */
export const WorkInteractionReplyDraftSchema = z.strictObject({
	id: z.uuid(),
	body: z.string().min(1).max(6_000),
	rationale: z
		.string()
		.min(1)
		.max(2_000)
		.describe("Why the drafting tedi proposed this reply"),
	drafterId: z.string().describe("The drafting tedi's id"),
	drafterName: z
		.string()
		.nullable()
		.describe(
			"The drafting tedi's display name; null when it cannot be resolved",
		),
	createdAt: z.string(),
	turnType: z
		.string()
		.nullable()
		.describe("The drafter's turn-type label; acceptance is measured per type"),
	delivery: z
		.enum(["review", "auto"])
		.describe(
			"`review`: waits for the user to accept, edit, or replace it; `auto`: the server judged it safe to send without review",
		),
	gate: AgentReplyDeliveryGateResultSchema.nullable()
		.optional()
		.describe(
			"Audit of the Clef delivery gate behind `delivery`; null when the gate was not reached",
		),
});
export type WorkInteractionReplyDraft = z.infer<
	typeof WorkInteractionReplyDraftSchema
>;

/**
 * Answer metadata convention for a response that started from a reply draft.
 * Clients write these keys into `respond_to_work_interaction.metadata`; draft
 * acceptance (`get_agent_reply_draft_acceptance`) is measured from them.
 */
export const WorkInteractionDraftAnswerMetadataSchema = z.object({
	draftId: z.uuid().describe("The `latestDraft.id` the answer started from"),
	draftOutcome: z
		.enum(["accepted", "edited", "replaced"])
		.describe(
			"`accepted`: sent unchanged; `edited`: sent after edits; `replaced`: the draft was discarded and the user wrote their own answer",
		),
	editRatio: z
		.number()
		.min(0)
		.max(1)
		.describe(
			"Normalized edit distance between draft and sent body: 0 unchanged, 1 fully rewritten",
		),
});
export type WorkInteractionDraftAnswerMetadata = z.infer<
	typeof WorkInteractionDraftAnswerMetadataSchema
>;

export const RefreshDecisionSourcesInputSchema = z.strictObject({
	projectId: z.uuid().optional(),
});
export const RefreshDecisionSourcesResultSchema = z.strictObject({
	created: z.number().int().nonnegative(),
	superseded: z.number().int().nonnegative().default(0),
	scanned: z.number().int().nonnegative(),
	hasMore: z.boolean(),
});
