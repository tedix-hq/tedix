import * as z from "zod";
import { AgentReplyDraftEligibilitySchema } from "./agent-turn-triage-policy";
import { TediCareerStageSchema } from "./tedi-career-stage";

export const GetAgentReplyDraftAcceptanceInputSchema = z.strictObject({
	since: z.iso
		.datetime()
		.optional()
		.describe("Only count drafts created at or after this time"),
});

export const AgentReplyDraftAcceptanceRowSchema = z.object({
	turnType: z.string().nullable(),
	drafts: z.number().int().min(0).describe("Drafts proposed"),
	decided: z
		.number()
		.int()
		.min(0)
		.describe(
			"Drafts the user answered with and cited (accepted + edited + replaced)",
		),
	accepted: z.number().int().min(0),
	edited: z.number().int().min(0),
	replaced: z.number().int().min(0),
	rate: z
		.number()
		.min(0)
		.max(1)
		.describe("accepted / decided; 0 when none decided"),
	eligible: z
		.boolean()
		.describe(
			"decided ≥ minDrafts and rate ≥ minRate. Measurement only; delivery is governed by policy autoSend",
		),
	autoSent: z.number().int().min(0).describe("Drafts delivered `auto`"),
	autoFollowedUp: z
		.number()
		.int()
		.min(0)
		.describe(
			"Auto drafts with a user follow-up: the earliest answer by the user with metadata.source `user-reply` on the draft's question or on the same session's next decision-capture question",
		),
	overridden: z
		.number()
		.int()
		.min(0)
		.describe(
			"Auto drafts whose follow-up replyClass is missing or not one of continue, approve, ship, fan-out, question (the user redirected the agent), or that the agent's next turn declined (a later question's metadata.priorDraft.draftOutcome `rejected`)",
		),
	overrideRate: z
		.number()
		.min(0)
		.max(1)
		.describe("overridden / autoSent; 0 when nothing was auto-sent"),
});

export const GetAgentReplyDraftAcceptanceResultSchema = z.object({
	byTurnType: z.array(AgentReplyDraftAcceptanceRowSchema),
	policy: AgentReplyDraftEligibilitySchema,
});

export const GetAgentReplyDraftLeaderboardInputSchema = z.strictObject({
	since: z.iso
		.datetime()
		.describe(
			"Start of the period (e.g. this week); drafts created at or after it",
		),
	todaySince: z.iso
		.datetime()
		.describe("Start of today, in the caller's time zone"),
});

const AgentReplyDraftScoreSchema = z.object({
	answered: z
		.number()
		.int()
		.min(0)
		.describe("Drafts written (knocks answered)"),
	autoSent: z.number().int().min(0).describe("Drafts delivered `auto`"),
	stood: z
		.number()
		.int()
		.min(0)
		.describe(
			"Auto drafts not overridden plus review drafts accepted as written",
		),
	corrected: z
		.number()
		.int()
		.min(0)
		.describe("Edited or replaced drafts plus overridden auto drafts"),
	steered: z
		.number()
		.int()
		.min(0)
		.describe(
			"Steering drafts: replies that put an off-track agent back on course",
		),
	avgReplySeconds: z
		.number()
		.int()
		.min(0)
		.nullable()
		.describe("Mean seconds from the question to the draft"),
});

const AgentReplyDraftLevelSchema = z.object({
	stage: TediCareerStageSchema,
	nextStage: TediCareerStageSchema.nullable().describe(
		"The stage the ladder promotes to next; null at its top",
	),
	stood: z
		.number()
		.int()
		.min(0)
		.describe("Replies that stood since the current stage began"),
	corrected: z
		.number()
		.int()
		.min(0)
		.describe("Replies corrected since the current stage began"),
	target: z
		.number()
		.int()
		.min(0)
		.nullable()
		.describe("Replies that must stand to reach nextStage"),
	minStandingRate: z.number().min(0).max(1),
	streakDays: z
		.number()
		.int()
		.min(0)
		.describe(
			"Consecutive UTC days, ending today or yesterday, with a reply that stood",
		),
});

export const GetAgentReplyDraftLeaderboardResultSchema = z.object({
	tedis: z.array(
		z.object({
			tediId: z.string(),
			name: z.string(),
			avatar: z.string().nullable().describe("URL or emoji"),
			week: AgentReplyDraftScoreSchema,
			today: AgentReplyDraftScoreSchema,
			level: AgentReplyDraftLevelSchema.nullable().describe(
				"Career stage earned from replies that stood; null before the tedi has one",
			),
		}),
	),
});

export const GetDecisionCaptureHealthInputSchema = z.strictObject({
	since: z.iso
		.datetime()
		.describe("Start of the period (e.g. today); records at or after it"),
});

export const GetDecisionCaptureHealthResultSchema = z.object({
	turns: z
		.number()
		.int()
		.min(0)
		.describe("Decision-capture questions from the caller's agent turns"),
	drafts: z
		.number()
		.int()
		.min(0)
		.describe("Tedi reply drafts on those questions"),
	lessons: z
		.number()
		.int()
		.min(0)
		.describe("Lesson deliveries to the caller's agent sessions"),
});
