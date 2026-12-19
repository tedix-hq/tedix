import * as z from "zod";

export const FlywheelPulseSchema = z.object({
	/** Last rationale record created */
	lastRationale: z
		.object({
			id: z.string(),
			action: z.string(),
			category: z.string(),
			confidence: z.number(),
			outcomeStatus: z.string(),
			createdAt: z.string(),
		})
		.nullable(),
	/** Last memory fact learned (bridged from observation or direct) */
	lastFactLearned: z
		.object({
			id: z.string(),
			summary: z.string().nullable(),
			factType: z.string(),
			confidence: z.number(),
			source: z.string().nullable(),
			createdAt: z.string().nullable(),
		})
		.nullable(),
	/** Last skill recorded or improved */
	lastSkillActivity: z
		.object({
			id: z.string(),
			title: z.string(),
			revision: z.number(),
			updatedAt: z.string().nullable(),
		})
		.nullable(),
	/** Last muscle memory registered or crystallized */
	lastMuscleActivity: z
		.object({
			id: z.string(),
			name: z.string(),
			kind: z.string(),
			origin: z.string(),
			updatedAt: z.string().nullable(),
		})
		.nullable(),
	/** Last MCP tool call (from telemetry) */
	lastToolCall: z
		.object({
			toolName: z.string().nullable(),
			success: z.boolean().nullable(),
			createdAt: z.string(),
		})
		.nullable(),
	/** Count of rationale records in last 24h */
	decisionsLast24h: z.number(),
	/** Count of facts learned in last 24h */
	factsLearnedLast24h: z.number(),
	/** Count of skill executions (success + failure) in last 24h, from the canonical skill_usage_events ledger */
	skillUsagesLast24h: z.number(),
});

const FactLifecycleTierSchema = z.enum([
	"probation",
	"active_low",
	"active_mid",
	"active_high",
	"gold",
]);

export const FactLifecycleSchema = z.object({
	/** Distribution of facts across lifecycle tiers */
	tiers: z.array(
		z.object({
			tier: FactLifecycleTierSchema,
			count: z.number(),
			avgConfidence: z.number(),
			label: z.string(),
		}),
	),
	/** Total fact count */
	totalFacts: z.number(),
	/** Facts with high usage ratio (gold tier: confidence > 0.85 and accessCount > 5) */
	goldCount: z.number(),
	/** Facts still in probation (status = 'probation') */
	probationCount: z.number(),
	/** Confidence distribution histogram (10 buckets: 0-10%, 10-20%, ..., 90-100%) */
	confidenceHistogram: z.array(
		z.object({
			bucket: z.string(),
			count: z.number(),
		}),
	),
});

export const OrphanRunHealthSchema = z.object({
	asOf: z.string(),
	organizationId: z.string(),
	thresholds: z.object({
		orphanAgeMinutes: z.number(),
		activityWindowMinutes: z.number(),
	}),
	sampleLimit: z.number(),
	candidateCount: z.number(),
	candidateCountRelation: z.enum(["exact", "at_least"]),
	succeededLostCount: z.number(),
	succeededLostCountRelation: z.enum(["exact", "at_least"]),
	truncated: z.boolean(),
	samples: z.array(
		z.object({
			tediId: z.string(),
			organizationId: z.string(),
			runId: z.string(),
			conversationId: z.string().nullable(),
			runtimeBackend: z.string(),
			runtimeExternalId: z.string().nullable(),
			startedEventId: z.string(),
			startedAt: z.string(),
			succeededLost: z.boolean(),
		}),
	),
});
