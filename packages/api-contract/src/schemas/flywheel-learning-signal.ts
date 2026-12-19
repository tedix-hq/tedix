import * as z from "zod";
import { JsonValueSchema } from "./common";

export const FlywheelWindowInputSchema = z.object({
	tediId: z.uuid(),
	windowDays: z.number().min(1).max(90).optional().default(14),
});

export const BrainProducerQualitySchema = z.object({
	windowDays: z.number(),
	since: z.string(),
	producers: z.array(
		z.object({
			producer: z.string(),
			factsLearned: z.number(),
			activeFacts: z.number(),
			archivedFacts: z.number(),
			probationFacts: z.number(),
			withProvenance: z.number(),
			retrievedFacts: z.number(),
			feedbackTouchedFacts: z.number(),
			citedFacts: z.number(),
			avgConfidence: z.number(),
			score: z.number(),
			status: z.enum(["healthy", "thin", "missing"]),
			rates: z.object({
				provenance: z.number(),
				lifecycle: z.number(),
				retrieval: z.number(),
				feedback: z.number(),
				citation: z.number(),
				archive: z.number(),
			}),
			gaps: z.array(z.string()),
		}),
	),
	summary: z.object({
		producerCount: z.number(),
		factsLearned: z.number(),
		healthyProducers: z.number(),
		thinProducers: z.number(),
		missingProducers: z.number(),
	}),
});

const DecisionEpisodeNodeSchema = z.object({
	id: z.string(),
	type: z.enum([
		"decision",
		"fact",
		"outcome",
		"run",
		"work_item",
		"tool_call",
		"payment",
		"objective",
		"approval_request",
	]),
	label: z.string(),
	properties: z.record(z.string(), JsonValueSchema),
});

const DecisionEpisodeEdgeSchema = z.object({
	source: z.string(),
	target: z.string(),
	type: z.string(),
	properties: z.record(z.string(), JsonValueSchema),
});

export const DecisionEpisodeSchema = z.object({
	decisionId: z.string(),
	action: z.string(),
	category: z.string(),
	outcomeStatus: z.string(),
	confidence: z.number(),
	createdAt: z.string(),
	completedAt: z.string().nullable(),
	objectiveId: z.string().nullable(),
	approvalRequestId: z.string().nullable(),
	/** WS1 execution link: the runtime run this decision belongs to. */
	runId: z.string().nullable(),
	/** WS1 execution links: tool-call refs stored on the record at write time. */
	toolCallRefs: z.array(z.string()),
	/** WS1: span-checkable proof stored with the outcome claim. */
	proofRef: z.object({ kind: z.string(), ref: z.string() }).nullable(),
	factIds: z.array(z.string()),
	workItemIds: z.array(z.string()),
	toolCallCount: z.number(),
	paymentEventCount: z.number(),
	nodes: z.array(DecisionEpisodeNodeSchema),
	edges: z.array(DecisionEpisodeEdgeSchema),
});

export const DecisionEpisodeQualitySchema = z.object({
	episodeCount: z.number(),
	decisionsWithoutFacts: z.number(),
	pendingOutcomes: z.number(),
	episodesWithoutWorkItems: z.number(),
	episodesWithoutToolCalls: z.number(),
	/** WS1 proof gate: episodes with NO runId, work item, or tool-call ref. */
	episodesWithoutExecutionLinks: z.number(),
	/** WS1 proof gate: episodes whose outcome claim carries a proof ref. */
	episodesWithProofRefs: z.number(),
	episodesWithPayments: z.number(),
	averageEdgesPerEpisode: z.number(),
	gaps: z.array(z.string()),
});

export const LearningReplayValidationSchema = z.object({
	windowDays: z.number(),
	since: z.string(),
	ready: z.boolean(),
	score: z.number(),
	categories: z.array(
		z.object({
			category: z.string(),
			total: z.number(),
			successes: z.number(),
			failures: z.number(),
			withFacts: z.number(),
		}),
	),
	transitions: z.array(
		z.object({
			failureDecisionId: z.string(),
			successDecisionId: z.string(),
			category: z.string(),
			failureAction: z.string(),
			successAction: z.string(),
			failureAt: z.string(),
			successAt: z.string(),
			sharedEvidenceCount: z.number(),
		}),
	),
	signals: z.array(
		z.object({
			key: z.string(),
			label: z.string(),
			value: z.number(),
			status: z.enum(["healthy", "thin", "missing"]),
		}),
	),
	gaps: z.array(z.string()),
});
