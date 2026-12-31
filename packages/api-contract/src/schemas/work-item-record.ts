import { TaskRepeatSchema } from "../utils/task-repeat";
import * as z from "zod";
import { TaskContractTermsSchema } from "./task-contract-terms";
import { runnerCapabilitySchema } from "./runner-routing";
import { WorkItemReviewPolicySchema } from "./work-item-verification";
import {
	JsonRecordSchema,
	WorkItemDispositionSchema,
	WorkItemKindSchema,
	WorkItemOwnerTypeSchema,
	WorkItemRiskLevelSchema,
} from "@tedix/api-contract/schemas/work-item-fields";
import {
	WorkAttemptSchema,
	WorkAttemptSettlementSchema,
	WorkExecutorReferenceSchema,
} from "@tedix/api-contract/schemas/work-attempts";

/** Direct workspace tasks have a home; project tasks may appear in many workspaces. */
export function workspaceIdFromTaskIntent(
	sourceIntentId: string | null | undefined,
): string | undefined {
	return sourceIntentId?.match(/^workspace:([^:]+):task:/)?.[1];
}

export const WorkItemAcceptanceContractSchema = z
	.object({
		version: z.literal(1),
		taskContract: TaskContractTermsSchema.optional(),
		doneLooksLike: z
			.string()
			.max(2_000)
			.optional()
			.describe(
				"Plain-language statement of the accepted outcome. Delegated Work also requires taskContract terms.",
			),
	})
	.strict();

export const WorkSpecificationConflictSchema = z.strictObject({
	expectedWorkItemVersion: z.number().int().positive(),
	currentWorkItemVersion: z.number().int().positive(),
	changes: z
		.array(
			z.strictObject({
				workItemVersion: z.number().int().positive(),
				eventType: z.string().trim().min(1).max(200),
				changedFields: z.array(z.string().trim().min(1).max(200)).max(100),
				occurredAt: z.iso.datetime(),
			}),
		)
		.max(50),
	changesTruncated: z.boolean(),
});

/** Rolled-up business disposition over a subtree/project. */
export const WorkItemAggregateDispositionSchema = z.enum([
	"empty",
	"proposed",
	"accepted",
	"completed",
	"cancelled",
]);
export type WorkItemAggregateDisposition = z.infer<
	typeof WorkItemAggregateDispositionSchema
>;

export const WorkItemPrioritySchema = z.enum([
	"urgent",
	"high",
	"normal",
	"low",
]);

/**
 * Planning labels kept in Work metadata. `complexity` picks the runner tier;
 * `size` and `estimateHours` help people plan. Like priority, they are not
 * part of the admitted specification, so a running Attempt keeps its lease.
 * `null` clears a label.
 */
export const WorkPlanningLabelsSchema = z.strictObject({
	complexity: z.enum(["mechanical", "general", "hard"]).nullable().optional(),
	size: z.enum(["small", "medium", "large"]).nullable().optional(),
	estimateHours: z
		.number()
		.positive()
		.max(2000)
		.nullable()
		.optional()
		.describe("Expected hands-on working hours, not calendar time."),
	providesCapability: runnerCapabilitySchema
		.nullable()
		.optional()
		.describe(
			"The runner capability this Work will provide. Checks that miss it share one question on this Work instead of asking one each.",
		),
	repeats: TaskRepeatSchema.nullable()
		.optional()
		.describe(
			"Makes a person's task repeat from its due date; null ends it after the open copy. A task a tedi repeats also carries this rule: null ends it and cancels the open copy, unless a run is under way. Start that with repeat_work_item. To skip one, move dueDate to the next day.",
		),
	repeatsPaused: z
		.literal(true)
		.nullable()
		.optional()
		.describe(
			"Only for a task a tedi repeats: true starts no new run until it is null again. A day that passed meanwhile is left out.",
		),
});
export type WorkPlanningLabels = z.infer<typeof WorkPlanningLabelsSchema>;

/**
 * Purpose classification for canonical Work Items. `objective` is the normal
 * path; maintenance/incident/hygiene are time-bounded operational exceptions.
 */
export const WorkItemClassSchema = z.enum([
	"objective",
	"maintenance",
	"incident",
	"hygiene",
]);
export type WorkItemClass = z.infer<typeof WorkItemClassSchema>;

export const WorkItemRelationTypeSchema = z.enum([
	"blocks",
	"supersedes",
	"duplicates",
	"references",
]);

export const WorkItemSchema = z.object({
	id: z.uuid(),
	orgId: z.uuid(),
	title: z.string(),
	description: z.string().nullable(),
	disposition: WorkItemDispositionSchema,
	workKind: WorkItemKindSchema,
	riskLevel: WorkItemRiskLevelSchema,
	reviewPolicy: WorkItemReviewPolicySchema,
	handedInAt: z.string().nullable(),
	reviewDueAt: z.string().nullable(),
	reviewWorkItemId: z.uuid().nullable(),
	handedInAttemptId: z.uuid().nullable(),
	reviewOfWorkItemId: z.uuid().nullable(),
	reviewRound: z.number().int().nonnegative(),
	acceptanceContract: WorkItemAcceptanceContractSchema.nullable(),
	requiredCapabilities: z.array(z.string()),
	requiredAuthorities: z.array(z.string()),
	priority: WorkItemPrioritySchema,
	objectiveId: z.uuid().nullable(),
	workClass: WorkItemClassSchema.nullable(),
	purposeExceptionExpiresAt: z.iso.datetime().nullable(),
	projectId: z.uuid().nullable(),
	parentWorkItemId: z.uuid().nullable(),
	executorType: WorkExecutorReferenceSchema.shape.type.nullable(),
	executorId: z.string().min(1).max(300).nullable(),
	dispatchState: z.enum(["held", "ready"]).nullable(),
	delegationDepth: z.number().int().min(0).max(10).nullable(),
	maxAttempts: z.number().int().min(1).max(20).nullable(),
	rootWorkItemId: z.uuid().nullable(),
	rootGoal: z.string().max(10_000).nullable(),
	budgetShareMicros: z.number().int().min(0).max(1_000_000).nullable(),
	sourceSessionKey: z.string().nullable(),
	sourceIntentId: z.string().nullable(),
	accountableOwnerType: WorkItemOwnerTypeSchema.nullable(),
	accountableOwnerId: z.string().nullable(),
	stewardType: WorkItemOwnerTypeSchema.nullable(),
	stewardId: z.string().nullable(),
	reviewerType: WorkItemOwnerTypeSchema.nullable(),
	reviewerId: z.string().nullable(),
	dueDate: z.string().nullable(),
	deadline: z.string().nullable(),
	startAt: z.iso
		.datetime()
		.nullable()
		.describe(
			"Start date. Runners are not handed the Work before it; null when there is none.",
		),
	durationDays: z
		.number()
		.int()
		.positive()
		.max(3650)
		.nullable()
		.describe("Null when work has no planned duration."),
	provenance: JsonRecordSchema.nullable(),
	metadata: JsonRecordSchema.nullable(),
	admissionSpecRevision: z
		.string()
		.trim()
		.min(1)
		.max(200)
		.describe(
			"Opaque current admission-specification revision used with the Work Item version for exact CAS updates.",
		),
	createdAt: z.string(),
	updatedAt: z.string().nullable(),
	acceptedAt: z.string().nullable(),
	completedAt: z.string().nullable(),
	cancelledAt: z.string().nullable(),
	landedAt: z
		.string()
		.nullable()
		.describe(
			"When the repository observer first saw a commit carrying this Work's trailer reach the observed branch. Null until a push observation lands it.",
		),
	version: z.number().int().positive(),
});
export const WorkAttemptCloseoutResultSchema = z.object({
	workItem: WorkItemSchema,
	attempt: WorkAttemptSchema,
	settlement: WorkAttemptSettlementSchema.optional(),
	interactionId: z.uuid().optional(),
});

export type WorkItem = z.infer<typeof WorkItemSchema>;
