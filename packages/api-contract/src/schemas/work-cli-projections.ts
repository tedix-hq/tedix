import { WorkItemClassSchema, WorkItemSchema } from "./work-item-record";
import * as z from "zod";
import {
	WorkListReadinessCountsSchema,
	WorkListReadinessFilterSchema,
	WorkListReadinessSchema,
} from "@tedix/api-contract/schemas/work-readiness";
import {
	JsonRecordSchema,
	WorkItemDispositionSchema,
	WorkItemKindSchema,
} from "@tedix/api-contract/schemas/work-item-fields";
import { WorkExecutorSchema } from "@tedix/api-contract/schemas/work-execution";
import {
	WorkAttemptSchema,
	WorkExecutorReferenceSchema,
} from "@tedix/api-contract/schemas/work-attempts";
import { WorkEvidenceSchema } from "@tedix/api-contract/schemas/work-evidence";
import { WorkEventSchema } from "@tedix/api-contract/schemas/work-activity";
import { WorkFactoryProjectionCursorSchema } from "@tedix/api-contract/schemas/work-factory-projections";

/** Exact bounded CLI read shapes; full Work records remain separate. */
export const WorkCliBoardRowSchema = WorkItemSchema.pick({
	id: true,
	workKind: true,
	disposition: true,
	riskLevel: true,
	priority: true,
	title: true,
	projectId: true,
	createdAt: true,
	landedAt: true,
})
	.extend({
		title: z.string().max(500),
		activeAttempt: z
			.strictObject({
				agentSession: z.string().max(300).nullable(),
				executorId: z.string().max(300),
			})
			.nullable(),
		readiness: WorkListReadinessSchema.nullable().optional(),
	})
	.strict();
export const WorkCliResolveRowSchema = WorkCliBoardRowSchema.omit({
	activeAttempt: true,
	readiness: true,
});
export const ListWorkCliProjectionInputSchema = z.strictObject({
	view: z.enum(["board", "resolve"]).default("board"),
	disposition: WorkItemDispositionSchema.optional(),
	workKind: WorkItemKindSchema.optional(),
	projectId: z.uuid().optional(),
	epicId: z
		.uuid()
		.optional()
		.describe("Only Work Items attached to this epic."),
	parentWorkItemId: z
		.uuid()
		.optional()
		.describe("Only the direct children of this Work Item."),
	objectiveId: z.uuid().optional(),
	workClass: WorkItemClassSchema.optional(),
	executor: WorkExecutorSchema.optional(),
	executorType: WorkExecutorReferenceSchema.shape.type
		.optional()
		.describe(
			"Match this executor type. When provided, executor names match exact IDs within the type.",
		),
	idPrefix: z
		.string()
		.regex(/^[0-9a-f-]{6,36}$/)
		.optional(),
	titleContains: z.string().min(1).max(200).optional(),
	searchText: z
		.string()
		.min(1)
		.max(200)
		.optional()
		.describe(
			"Match every query word in the title or description, ignoring case, punctuation and order.",
		),
	customerVisibleOnly: z.boolean().optional(),
	changedSince: z.iso
		.datetime()
		.optional()
		.describe(
			"Server-side filter: keep only Work Items created or changed at or after this instant (COALESCE(updated_at, created_at)).",
		),
	changedUntil: z.iso
		.datetime()
		.optional()
		.describe(
			"Server-side filter: keep only Work Items created or changed at or before this instant (COALESCE(updated_at, created_at)).",
		),
	readiness: WorkListReadinessFilterSchema.optional(),
	includeReadiness: z
		.boolean()
		.optional()
		.describe("Board view: add each accepted row's readiness."),
	includeReadinessReasons: z
		.boolean()
		.optional()
		.describe(
			"With includeReadiness, on the first page of an accepted or readiness-filtered board, add readinessCounts with a count per reason. This checks every matching accepted Work Item, so ask only when you show the totals.",
		),
	includeCapabilityBlockers: z
		.boolean()
		.optional()
		.describe(
			"On the first board page, include the capability blocker groups for accepted coding Work in readinessCounts.",
		),
	limit: z
		.number()
		.int()
		.min(1)
		.transform((limit) => Math.min(limit, 50))
		.default(50)
		.describe(
			"Rows per page, at most 50. A larger value returns 50 rows; follow pagination.hasMore with offset for the rest.",
		),
	offset: z.number().int().nonnegative().default(0),
});
const WorkCliPaginationSchema = z.strictObject({
	limit: z.number().int().min(1).max(50),
	offset: z.number().int().nonnegative(),
	total: z.number().int().nonnegative(),
	hasMore: z.boolean(),
});
export const ListWorkCliProjectionResultSchema = z.discriminatedUnion("view", [
	z.strictObject({
		view: z.literal("board"),
		data: z.array(WorkCliBoardRowSchema).max(50),
		pagination: WorkCliPaginationSchema,
		readinessCounts: WorkListReadinessCountsSchema.optional(),
	}),
	z.strictObject({
		view: z.literal("resolve"),
		data: z.array(WorkCliResolveRowSchema).max(50),
		pagination: WorkCliPaginationSchema,
	}),
]);
export const WorkCheckpointProjectionSchema = WorkItemSchema.pick({
	id: true,
	projectId: true,
	orgId: true,
	disposition: true,
}).strict();
export const WorkCheckpointProjectionInputSchema = z.strictObject({
	id: z.uuid(),
});
export const WorkAttemptCliRouteSchema = z.object({
	executor: z.string().min(1).max(64),
	modelProvider: z.string().min(1).max(200),
	model: z.string().min(1).max(512),
});
export const WorkAttemptCheckoutRepositorySchema = z
	.string()
	.regex(/^[\w.-]+\/[\w.-]+$/);

export const WorkAttemptCliRowSchema = WorkAttemptSchema.pick({
	id: true,
	attemptNumber: true,
	runtimeState: true,
	outcome: true,
	executorType: true,
	executorId: true,
	externalSessionKey: true,
	startedAt: true,
	heartbeatAt: true,
	expiresAt: true,
	finishedAt: true,
	summary: true,
})
	.extend({
		runnerMetrics: JsonRecordSchema.optional(),
		route: WorkAttemptCliRouteSchema.optional(),
		checkoutRepository: WorkAttemptCheckoutRepositorySchema.optional(),
	})
	.strict();
export const WorkEvidenceCliRowSchema = WorkEvidenceSchema.pick({
	id: true,
	claimKey: true,
	kind: true,
	disposition: true,
	uri: true,
	label: true,
	attemptId: true,
	submittedByType: true,
	submittedById: true,
	submittedAt: true,
	reviewedByType: true,
	reviewedById: true,
	reviewedAt: true,
	reviewReason: true,
}).strict();
export const WorkEventCliRowSchema = WorkEventSchema.pick({
	sequence: true,
	id: true,
	eventType: true,
	actorType: true,
	actorId: true,
	attemptId: true,
	occurredAt: true,
}).strict();
export const WorkCliLedgerInputSchema = z.strictObject({
	id: z.uuid(),
	cursor: WorkFactoryProjectionCursorSchema.strict().optional(),
	limit: z.number().int().min(1).max(100).default(50),
});
export const WorkEvidenceCliLedgerInputSchema = WorkCliLedgerInputSchema.extend(
	{
		claimKey: WorkEvidenceSchema.shape.claimKey.optional(),
		disposition: WorkEvidenceSchema.shape.disposition.optional(),
	},
);
export const CLI_ATTEMPT_BATCH_SIZE = 10;
export const WorkAttemptCliProjectionInputSchema = z.union([
	WorkCliLedgerInputSchema,
	z.strictObject({
		workItemIds: z.array(z.uuid()).min(1).max(CLI_ATTEMPT_BATCH_SIZE),
		limit: z.number().int().min(1).max(2).default(2),
	}),
]);
export const ListWorkAttemptCliProjectionResultSchema = z.strictObject({
	data: z.array(WorkAttemptCliRowSchema).max(100),
	nextCursor: WorkFactoryProjectionCursorSchema.strict().nullable(),
	pages: z
		.array(
			z.strictObject({
				workItemId: z.uuid(),
				data: z.array(WorkAttemptSchema).max(2),
				nextCursor: WorkFactoryProjectionCursorSchema.strict().nullable(),
			}),
		)
		.max(CLI_ATTEMPT_BATCH_SIZE)
		.optional(),
});
export const ListWorkEvidenceCliProjectionResultSchema = z.strictObject({
	data: z.array(WorkEvidenceCliRowSchema).max(100),
	nextCursor: WorkFactoryProjectionCursorSchema.strict().nullable(),
});
export const WorkCliEventInputSchema = z.strictObject({
	id: z.uuid(),
	afterSequence: z.number().int().nonnegative().optional(),
	limit: z.number().int().min(1).max(100).default(100),
});
export const ListWorkEventCliProjectionResultSchema = z.strictObject({
	events: z.array(WorkEventCliRowSchema).max(100),
	nextSequence: z.number().int().positive().nullable(),
});
