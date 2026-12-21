import * as z from "zod";
import { JsonValueSchema } from "../schemas/common";
import { ConnectionCapabilitySchema } from "../schemas/connections";
import { CronExecutionSchema } from "../schemas/cron-execution";
import { DelegationProfileSchema } from "./earned-delegation";
import { GrowthSnapshotMetricsSchema } from "./growth-snapshots";

const TediOperationsObjectiveSchema = z.object({
	id: z.string(),
	status: z.string(),
	gateConfig: z.record(z.string(), JsonValueSchema).nullable(),
});

const TediOperationsRationaleSchema = z.object({
	id: z.string(),
	action: z.string(),
	category: z.string(),
	outcomeStatus: z.string(),
	createdAt: z.string(),
});

const TediOperationsPulseSchema = z.object({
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
	lastToolCall: z
		.object({
			toolName: z.string().nullable(),
			success: z.boolean().nullable(),
			createdAt: z.string(),
		})
		.nullable(),
	decisionsLast24h: z.number(),
	factsLearnedLast24h: z.number(),
});

export const TediOperationsSummarySchema = z.object({
	tediId: z.string(),
	delegationProfile: DelegationProfileSchema,
	pulse: TediOperationsPulseSchema,
	objectives: z.array(TediOperationsObjectiveSchema),
	growthMetrics: GrowthSnapshotMetricsSchema.nullable(),
	crons: z.array(CronExecutionSchema),
	recentRationales: z.array(TediOperationsRationaleSchema),
	muscleCount: z.number(),
	completedObjectives: z.number(),
	approvalFatigueSignal: z
		.object({
			type: z.string(),
			evidence: z.array(z.string()),
		})
		.nullable(),
});
export type TediOperationsSummary = z.infer<typeof TediOperationsSummarySchema>;

export const EmbeddedSessionFailureReasonSchema = z.enum([
	"capacity_unavailable",
	"workspace_unavailable",
	"worker_unavailable",
]);

export const TediSetupSchema = z.object({
	tediId: z.string(),
	observedAt: z.string(),
	items: z.array(
		z.object({
			id: z.string(),
			kind: z.enum(["tool", "connection", "human", "build"]),
			state: z.enum(["ready", "missing", "needs_you"]),
			actionable: z.boolean().optional(),
			label: z.string(),
			detail: z.string(),
			href: z.string().regex(/^\/(?!\/)/),
			capabilities: z.array(ConnectionCapabilitySchema).optional(),
		}),
	),
});
export type TediSetup = z.infer<typeof TediSetupSchema>;
