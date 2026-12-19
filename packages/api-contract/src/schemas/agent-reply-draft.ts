import * as z from "zod";

export const AGENT_REPLY_LABELS = [
	"continue",
	"approve",
	"ship",
	"fan-out",
	"simplify",
	"verify",
	"challenge",
	"correction",
	"plain-english",
	"status",
	"frustration",
	"question",
	"instruction",
] as const;
export const AgentReplyLabelSchema = z.enum(AGENT_REPLY_LABELS);
export type AgentReplyLabel = z.infer<typeof AgentReplyLabelSchema>;

export const LabelAgentReplyInputSchema = z.object({
	turnText: z
		.string()
		.max(20_000)
		.describe("The agent message the operator replied to (context only)"),
	replyText: z
		.string()
		.min(1)
		.max(20_000)
		.describe("The operator's reply to classify"),
});

export const LabelAgentReplyResultSchema = z.object({
	status: z.enum(["ok", "unavailable"]),
	label: AgentReplyLabelSchema.nullable().describe(
		"Highest-probability reply class; null when unavailable",
	),
	p: z
		.number()
		.min(0)
		.max(1)
		.nullable()
		.describe("Probability of `label`; null when unavailable"),
	model: z.string(),
});
export type LabelAgentReplyResult = z.infer<typeof LabelAgentReplyResultSchema>;

export const RequestAgentReplyDraftInputSchema = z.strictObject({
	requestId: z
		.uuid()
		.describe(
			"The open decision-capture question (Work Interaction) to draft a reply for",
		),
});

export const AGENT_REPLY_DRAFT_INELIGIBLE_REASONS = [
	"not_open",
	"not_question",
	"not_decision_capture",
	"untriaged",
	"urgent",
	"drafting_disabled",
	"no_drafting_tedi",
	"attempts_exhausted",
	"steering_repeated",
] as const;
export const AgentReplyDraftIneligibleReasonSchema = z.enum(
	AGENT_REPLY_DRAFT_INELIGIBLE_REASONS,
);
export type AgentReplyDraftIneligibleReason = z.infer<
	typeof AgentReplyDraftIneligibleReasonSchema
>;

export const RequestAgentReplyDraftResultSchema = z.object({
	status: z
		.enum(["queued", "acknowledged", "ineligible"])
		.describe(
			"`queued`: a drafting turn was started, or one is in flight or already drafted (repeat requests are no-ops); `acknowledged`: the turn asked nothing, so the question was closed as acknowledged (policy fyi.autoAcknowledge) and no draft was started; `ineligible`: nothing was started",
		),
	reason: AgentReplyDraftIneligibleReasonSchema.optional().describe(
		"Why the question cannot be drafted; present only when ineligible",
	),
});
export type RequestAgentReplyDraftResult = z.infer<
	typeof RequestAgentReplyDraftResultSchema
>;

export const ProposeAgentReplyDraftInputSchema = z.strictObject({
	requestId: z.uuid().describe("The question being drafted for"),
	body: z
		.string()
		.trim()
		.min(1)
		.max(6_000)
		.describe("The proposed reply, written as the user would send it"),
	rationale: z
		.string()
		.trim()
		.min(1)
		.max(2_000)
		.describe(
			"Short evidence for the draft: priorities, preferences, or sessions it relies on",
		),
	turnType: z
		.string()
		.trim()
		.min(1)
		.max(64)
		.optional()
		.describe(
			"Turn-type label, preferably from the policy's turnTypeChoices; acceptance is measured per type",
		),
	reversible: z
		.boolean()
		.describe(
			"Your assertion that the next step this reply leads to is reversible: no deploy, publish or release, no deleting data, no force-push, no messages to other people, no payments or credentials. Committing and pushing reviewed code to main counts as reversible. Only `true` lets the reply be sent without review.",
		),
});

export const AGENT_REPLY_DRAFT_DELIVERIES = ["review", "auto"] as const;
export const AgentReplyDraftDeliverySchema = z
	.enum(AGENT_REPLY_DRAFT_DELIVERIES)
	.describe(
		"`review`: the user accepts, edits, or replaces it in Tedix OS; `auto`: it may be sent without review (policy autoSend on, reversible, quiet question, session budget not exhausted, every delivery-gate check passed)",
	);
export type AgentReplyDraftDelivery = z.infer<
	typeof AgentReplyDraftDeliverySchema
>;

export const ProposeAgentReplyDraftResultSchema = z.object({
	draftId: z.uuid(),
	delivery: AgentReplyDraftDeliverySchema,
});
