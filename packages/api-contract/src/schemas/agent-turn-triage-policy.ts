import * as z from "zod";
import { AgentReplyDeliveryGatePolicySchema } from "./agent-reply-delivery-gate";
import {
	AgentTurnTriageQuestionSchema,
	ClefQuestionIdSchema,
} from "./agent-turn-triage";
import { AgentTurnTriageModelSchema } from "./agent-turn-triage-models";
import { DecisionClassPoliciesSchema } from "./os-decision-deck";

/**
 * Few-shot examples in the drafting prompt: the target user's own recent
 * answers to similar decision-capture questions (same repository first, then
 * lexical similarity; answers that edited or replaced a draft rank higher).
 */
export const AgentReplyDraftExamplesPolicySchema = z.strictObject({
	enabled: z
		.boolean()
		.describe(
			"When false, the drafting prompt carries none of the user's past replies",
		),
	count: z
		.number()
		.int()
		.min(1)
		.max(10)
		.describe("How many past replies the drafting prompt carries at most"),
});
export type AgentReplyDraftExamplesPolicy = z.infer<
	typeof AgentReplyDraftExamplesPolicySchema
>;
export const DEFAULT_AGENT_REPLY_DRAFT_EXAMPLES: AgentReplyDraftExamplesPolicy =
	{ enabled: true, count: 5 };

/**
 * Tedi-drafted replies to quiet (`later`) decision-capture questions. Drafts
 * are proposals the human accepts, edits, or replaces unless `autoSend`
 * delivers a reversible one. Disabled unless a drafting tedi is named.
 */
export const AgentReplyDraftingPolicySchema = z.strictObject({
	enabled: z
		.boolean()
		.describe("When false, request_agent_reply_draft answers `ineligible`"),
	tediId: z
		.uuid()
		.optional()
		.describe(
			"The active tedi that drafts replies; the only principal allowed to call propose_agent_reply_draft",
		),
	skillSlug: z
		.string()
		.trim()
		.min(1)
		.max(128)
		.optional()
		.describe(
			"Optional skill the drafting tedi loads before drafting (for example the operator's reply-style skill)",
		),
	examples: AgentReplyDraftExamplesPolicySchema.default(
		DEFAULT_AGENT_REPLY_DRAFT_EXAMPLES,
	).describe(
		"The user's own past replies to similar agent turns, shown to the drafting tedi as examples; on by default",
	),
});
export type AgentReplyDraftingPolicy = z.infer<
	typeof AgentReplyDraftingPolicySchema
>;

/**
 * Auto-send guardrails. A drafted reply is delivered `auto` (sent without the
 * human's review) only when this is enabled, the drafting tedi asserted the
 * proposed next step is reversible, the question is quiet (triage `ok`,
 * `later`, no urgent labels) and fewer than `maxConsecutive` earlier questions
 * of the same agent session were auto-answered since the user last replied
 * there themselves, and every `deliveryGate` check passes. Otherwise the
 * draft waits for review. Off by default.
 */
export const AgentReplyAutoSendPolicySchema = z.strictObject({
	enabled: z
		.boolean()
		.describe("When false, every draft is delivered `review`"),
	maxConsecutive: z
		.number()
		.int()
		.min(0)
		.max(10)
		.describe(
			"Per agent session: at most this many auto-sent replies in a row before the user must reply themselves; 0 never auto-sends",
		),
});
export type AgentReplyAutoSendPolicy = z.infer<
	typeof AgentReplyAutoSendPolicySchema
>;

/**
 * What happens to a captured turn that asks the user for nothing (attention
 * `fyi`: the `asks_user` label below the needs-you threshold, no urgent label,
 * not off track). With `autoAcknowledge`, `request_agent_reply_draft` closes
 * such a question at once as acknowledged (answer metadata
 * `source: "triage-fyi"`, `delivery: "none"`) instead of drafting a reply:
 * it never reaches the user's inbox and never wakes the asking session.
 */
export const AgentTurnFyiPolicySchema = z.strictObject({
	autoAcknowledge: z
		.boolean()
		.describe(
			"When true, a question whose turn asks nothing is closed as acknowledged instead of drafted; when false, it stays open and may be drafted",
		),
});
export type AgentTurnFyiPolicy = z.infer<typeof AgentTurnFyiPolicySchema>;

/**
 * When a turn type has earned trust. Measurement only: eligibility does not
 * change delivery, which `autoSend` governs.
 */
export const AgentReplyDraftEligibilitySchema = z.strictObject({
	minRate: z
		.number()
		.min(0)
		.max(1)
		.describe("Minimum accepted / decided ratio for a turn type"),
	minDrafts: z
		.number()
		.int()
		.min(1)
		.max(100_000)
		.describe("Minimum decided drafts before a turn type can be eligible"),
});
export type AgentReplyDraftEligibility = z.infer<
	typeof AgentReplyDraftEligibilitySchema
>;

/** The turn type of every steering draft; counted on its own in acceptance and the leaderboard. */
export const AGENT_REPLY_STEER_TURN_TYPE = "steer";

/**
 * The wrong-turn check. Triage also asks Clef whether the agent is going off
 * track; at `steerWhen.gte` or above the turn is never urgent and its draft is
 * a short steering reply (`draft` replaces the turn-kind line of the drafting
 * prompt), stored with turn type {@link AGENT_REPLY_STEER_TURN_TYPE}. It goes
 * through the same auto-send guardrails, except the delivery-gate checks in
 * `gateSkips` (a steering reply corrects the agent by design). A session's
 * next off-track turn after a steering draft is not steered again: it needs
 * the user, with `escalateNeed` (`{{message}}`: the turn's first line) as the
 * one-line need.
 */
export const AgentTurnSteeringPolicySchema = z.strictObject({
	enabled: z.boolean().describe("When false, no turn is steered"),
	id: ClefQuestionIdSchema.describe(
		"Label id under which triage reports the off-track probability",
	),
	instructions: z
		.string()
		.trim()
		.min(1)
		.max(2000)
		.describe("The yes/no question: is the agent going off track?"),
	steerWhen: z.strictObject({
		gte: z
			.number()
			.min(0)
			.max(1)
			.describe("The turn is steered when the probability is ≥ gte"),
	}),
	draft: z
		.string()
		.trim()
		.min(1)
		.max(2000)
		.describe("What the drafting tedi is told to write for an off-track turn"),
	gateSkips: z
		.array(ClefQuestionIdSchema)
		.max(16)
		.describe("Delivery-gate check ids not asked for a steering draft"),
	escalateNeed: z
		.string()
		.trim()
		.min(1)
		.max(240)
		.describe(
			"The one-line need when the agent stays off track after steering; {{message}} is its first line",
		),
});
export type AgentTurnSteeringPolicy = z.infer<
	typeof AgentTurnSteeringPolicySchema
>;

export const DEFAULT_AGENT_REPLY_DRAFTING: AgentReplyDraftingPolicy = {
	enabled: false,
	examples: DEFAULT_AGENT_REPLY_DRAFT_EXAMPLES,
};
export const DEFAULT_AGENT_REPLY_DRAFT_ELIGIBILITY: AgentReplyDraftEligibility =
	{ minRate: 0.9, minDrafts: 50 };
export const DEFAULT_AGENT_REPLY_AUTO_SEND: AgentReplyAutoSendPolicy = {
	enabled: false,
	maxConsecutive: 3,
};
export const DEFAULT_AGENT_TURN_FYI: AgentTurnFyiPolicy = {
	autoAcknowledge: true,
};

const policyFields = {
	enabled: z
		.boolean()
		.describe("When false, triage answers `later` without a model call"),
	model: AgentTurnTriageModelSchema,
	questions: z
		.array(AgentTurnTriageQuestionSchema)
		.min(1)
		.max(32)
		.refine(
			(questions) =>
				new Set(questions.map((question) => question.id)).size ===
				questions.length,
			{ message: "Question ids must be unique" },
		),
	turnTypeChoices: z
		.array(z.string().trim().min(1).max(64))
		.min(2)
		.max(64)
		.optional()
		.describe("Optional turn-type vocabulary for classifying agent turns"),
	drafting: AgentReplyDraftingPolicySchema.default(
		DEFAULT_AGENT_REPLY_DRAFTING,
	).describe("Tedi-drafted replies to quiet questions; off by default"),
	eligibility: AgentReplyDraftEligibilitySchema.default(
		DEFAULT_AGENT_REPLY_DRAFT_ELIGIBILITY,
	).describe("Acceptance thresholds reported per turn type"),
	autoSend: AgentReplyAutoSendPolicySchema.default(
		DEFAULT_AGENT_REPLY_AUTO_SEND,
	).describe(
		"Guardrails for sending a reversible draft without review; off by default",
	),
	classPolicies: DecisionClassPoliciesSchema.optional().describe(
		"Per-class earned delivery; rejection or correction resets unchanged approvals. Existing autoSend and delivery gates still apply.",
	),
	deliveryGate: AgentReplyDeliveryGatePolicySchema.optional().describe(
		"Clef checks every auto-send candidate must pass; absent, the published installation default gate applies",
	),
	fyi: AgentTurnFyiPolicySchema.default(DEFAULT_AGENT_TURN_FYI).describe(
		"Turns that ask the user for nothing: closed as acknowledged by default",
	),
	steering: AgentTurnSteeringPolicySchema.optional().describe(
		"The wrong-turn check and its steering replies; absent, the published installation default applies",
	),
};

export const AgentTurnTriagePolicySchema = z.strictObject({
	...policyFields,
	version: z
		.number()
		.int()
		.min(1)
		.describe(
			"Policy version. Server-owned: incremented on every stored update",
		),
});
export type AgentTurnTriagePolicy = z.infer<typeof AgentTurnTriagePolicySchema>;

/** The writable part of a policy; `version` is assigned by the server. */
export const AgentTurnTriagePolicyInputSchema = z.strictObject(policyFields);
/** Input shape: defaulted fields may be omitted. */
export type AgentTurnTriagePolicyInput = z.input<
	typeof AgentTurnTriagePolicyInputSchema
>;

export const AgentTurnTriagePolicyStateSchema = z.object({
	policy: AgentTurnTriagePolicySchema,
	source: z
		.enum(["default", "stored"])
		.describe("`default` when no usable row is stored for this organization"),
	revision: z
		.number()
		.int()
		.min(0)
		.describe(
			"Compare-and-swap token. 0 means nothing is stored; pass it back as expectedRevision on the next write.",
		),
	updatedAt: z.string().nullable(),
});
export type AgentTurnTriagePolicyState = z.infer<
	typeof AgentTurnTriagePolicyStateSchema
>;

export const UpdateAgentTurnTriagePolicyInputSchema = z.object({
	policy: AgentTurnTriagePolicyInputSchema,
	expectedRevision: z
		.number()
		.int()
		.min(0)
		.describe(
			"The revision returned by get_agent_turn_triage_policy. 0 creates the row.",
		),
});
