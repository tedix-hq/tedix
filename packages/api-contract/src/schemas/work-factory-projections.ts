import * as z from "zod";
import {
	WorkItemDispositionSchema,
	WorkItemKindSchema,
	WorkItemRiskLevelSchema,
} from "@tedix/api-contract/schemas/work-item-fields";
import { WorkItemReadinessSchema } from "@tedix/api-contract/schemas/work-readiness";
import {
	WorkAttemptOutcomeSchema,
	WorkAttemptSchema,
	WorkAttemptStatusSchema,
} from "@tedix/api-contract/schemas/work-attempts";
import { WorkAttemptStepKindSchema } from "@tedix/api-contract/schemas/work-attempt-steps";

export const ACTIVITY_RESULT_OUTCOMES = [
	"succeeded",
	"landed_unverified",
	"failed",
	"rejected",
	"expired",
	"cancelled",
] as const;

export const WorkFactoryProjectionCursorSchema = z
	.object({
		at: z.iso.datetime(),
		id: z.uuid(),
	})
	.strict();

/** The queue is ordered by priority first, so its cursor carries the last row's priority. */
export const WorkQueueReadinessCursorSchema =
	WorkFactoryProjectionCursorSchema.extend({
		priority: z
			.enum(["urgent", "high", "normal", "low"])
			.optional()
			.describe("Priority of the last row on the previous page."),
	}).strict();

export const WorkFactoryItemSummarySchema = z
	.object({
		id: z.uuid(),
		title: z.string(),
		disposition: WorkItemDispositionSchema,
		workKind: WorkItemKindSchema,
		riskLevel: WorkItemRiskLevelSchema,
		priority: z.enum(["urgent", "high", "normal", "low"]),
		projectId: z
			.uuid()
			.nullable()
			.describe(
				"Nullable for organization-scoped Work that is not filed in a project.",
			),
		accountableOwnerType: z
			.enum(["user", "tedi", "team", "system"])
			.nullable()
			.describe("Nullable while proposed Work has no accountable owner."),
		accountableOwnerId: z
			.string()
			.nullable()
			.describe(
				"Nullable while proposed Work has no accountable owner identity.",
			),
	})
	.strict();

export const WorkQueueItemSummarySchema = WorkFactoryItemSummarySchema.extend({
	createdAt: z.iso.datetime(),
	updatedAt: z.iso
		.datetime()
		.nullable()
		.describe("Nullable until the accepted Work Item is first updated."),
}).strict();

export const WorkItemReadinessProjectionSchema = z
	.object({
		workItem: WorkQueueItemSummarySchema.extend({
			version: z.number().int().positive().optional(),
		}),
		readiness: WorkItemReadinessSchema,
	})
	.strict();

export const ListWorkReadinessProjectionInputSchema = z.strictObject({
	projectId: z
		.uuid()
		.optional()
		.describe(
			"Optional project filter; omission includes accepted Work across the organization.",
		),
	workKind: WorkItemKindSchema.optional().describe(
		"Optional Work kind filter; omission includes every accepted Work kind.",
	),
	cursor: WorkQueueReadinessCursorSchema.optional().describe(
		"Opaque accepted-queue timeline cursor; omit to read the newest bounded page.",
	),
	workItemIds: z
		.array(z.uuid())
		.min(1)
		.max(50)
		.optional()
		.describe("Read exactly these accepted Work Items; the cursor is ignored."),
	limit: z
		.number()
		.int()
		.min(1)
		.max(50)
		.default(25)
		.describe(
			"Maximum number of readiness rows per queue page: 50 (default: 25).",
		),
});

export const ListWorkReadinessProjectionResultSchema = z
	.object({
		data: z.array(WorkItemReadinessProjectionSchema).max(50),
		nextCursor: WorkQueueReadinessCursorSchema.nullable().describe(
			"Null when the accepted Work queue has no further bounded page.",
		),
		hasMore: z.boolean(),
		observedAt: z.iso.datetime(),
	})
	.strict();

export const WorkAttemptProjectionSchema = z
	.object({
		attempt: WorkAttemptSchema,
		workItem: WorkFactoryItemSummarySchema,
		laneState: z
			.enum(["ready", "needs-human", "blocked", "stale", "failed", "done"])
			.nullable()
			.optional(),
		lastStep: z
			.object({
				at: z.number().int().nonnegative(),
				kind: WorkAttemptStepKindSchema,
				text: z
					.string()
					.nullable()
					.describe("What the agent wrote; null for every other step kind."),
			})
			.strict()
			.nullable()
			.optional()
			.describe(
				"Only with `live`: the newest step the run reported, or null before its first.",
			),
	})
	.strict();

export const WorkRecoverySignalSchema = z.enum([
	"dependencies_blocked",
	"latest_attempt_failed",
	"latest_attempt_expired",
	"attempt_lease_elapsed",
	"dispatch_held",
]);

export const WorkRecoveryProjectionSchema = WorkFactoryItemSummarySchema.extend(
	{
		sortAt: z.iso.datetime(),
		signals: z.array(WorkRecoverySignalSchema).min(1),
		dispatchHoldReason: z
			.string()
			.optional()
			.describe(
				"Why a runner stopped starting this Work; present with the dispatch_held signal.",
			),
		blockingDependencyCount: z.number().int().nonnegative(),
		latestAttemptId: z
			.uuid()
			.nullable()
			.describe("Null when the Work Item has never started an attempt."),
		latestAttemptState: WorkAttemptStatusSchema.nullable().describe(
			"Null when no latest attempt exists.",
		),
		latestAttemptOutcome: WorkAttemptOutcomeSchema.nullable().describe(
			"Null while the latest attempt is unsettled or absent.",
		),
		latestAttemptFinishedAt: z.iso
			.datetime()
			.nullable()
			.describe("Null while the latest attempt is unfinished or absent."),
		latestAttemptExpiresAt: z.iso
			.datetime()
			.nullable()
			.describe(
				"Null when the latest attempt is absent or has no historical lease expiry.",
			),
	},
).strict();

const WorkFactoryPageInputSchema = z
	.object({
		cursor: WorkFactoryProjectionCursorSchema.optional().describe(
			"Opaque projection cursor; omit to start at the newest bounded page.",
		),
		limit: z.coerce.number().int().min(1).max(100).default(50),
	})
	.strict();

export const ListWorkAttemptProjectionInputSchema =
	WorkFactoryPageInputSchema.extend({
		includeLaneState: z
			.boolean()
			.optional()
			.describe("Include runner details for each attempt. Defaults to true."),
		live: z
			.boolean()
			.optional()
			.describe(
				"Only runs working now, each with its last step: active attempts whose lease has not ended. Lists the whole organization's runs, as the Work list does, and ignores `runtimeStates`.",
			),
		projectId: z
			.uuid()
			.optional()
			.describe(
				"Optional project filter; omission includes attempts from every project.",
			),
		workItemId: z
			.uuid()
			.optional()
			.describe(
				"Optional Work Item filter for a single item's attempt ledger.",
			),
		runtimeStates: z
			.array(WorkAttemptStatusSchema)
			.min(1)
			.max(8)
			.optional()
			.describe(
				"Optional runtime-state filter; omission includes every attempt state.",
			),
		outcomes: z
			.array(WorkAttemptOutcomeSchema)
			.min(1)
			.max(WorkAttemptOutcomeSchema.options.length)
			.optional()
			.describe(
				"Optional settled-outcome filter; omission includes settled and active attempts.",
			),
		executorType: z
			.enum(["human", "tedi", "external_agent"])
			.optional()
			.describe(
				"Optional executor-kind filter; omission includes every supported executor.",
			),
		feedActor: z
			.literal("tedis")
			.optional()
			.describe(
				"Limit attempts to the Updates → Tedis filter (tedis and outside agents).",
			),
	}).strict();

export const ListWorkAttemptProjectionResultSchema = z
	.object({
		data: z.array(WorkAttemptProjectionSchema),
		nextCursor: WorkFactoryProjectionCursorSchema.nullable().describe(
			"Null when the bounded attempt projection has no further page.",
		),
		hasMore: z.boolean(),
	})
	.strict();

export const ListWorkRecoveryProjectionInputSchema =
	WorkFactoryPageInputSchema.extend({
		projectId: z
			.uuid()
			.optional()
			.describe(
				"Optional project filter; omission includes recoverable Work from every project.",
			),
		workKind: WorkItemKindSchema.optional().describe(
			"Optional Work-kind filter for recovery triage.",
		),
		riskLevel: WorkItemRiskLevelSchema.optional().describe(
			"Optional risk filter for recovery triage.",
		),
		priority: z
			.enum(["urgent", "high", "normal", "low"])
			.optional()
			.describe("Optional priority filter for recovery triage."),
		signal: WorkRecoverySignalSchema.optional().describe(
			"Optional recovery-signal filter; omission includes every recovery reason.",
		),
	}).strict();

export const ListWorkRecoveryProjectionResultSchema = z
	.object({
		data: z.array(WorkRecoveryProjectionSchema),
		nextCursor: WorkFactoryProjectionCursorSchema.nullable().describe(
			"Null when the bounded recovery projection has no further page.",
		),
		hasMore: z.boolean(),
		observedAt: z.iso.datetime(),
	})
	.strict();
