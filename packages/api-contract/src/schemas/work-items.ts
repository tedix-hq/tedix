import * as z from "zod";
import { TaskContractTermsSchema } from "./task-contract-terms";
import { WorkItemIdOrPrefixSchema } from "./work-item-id";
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
import { OwnedChannelAuthorizationReceiptSchema } from "./mcp-governance";
import { WorkFactoryProjectionCursorSchema } from "@tedix/api-contract/schemas/work-factory-projections";
import { WorkCaseSchema } from "@tedix/api-contract/schemas/work-cases";
import { ResolvedWorkEvidenceSchema } from "@tedix/api-contract/schemas/work-evidence";
import { runnerCapabilitiesSchema } from "./runner-routing";
import { BoundedJsonObjectSchema } from "./bounded-json";
import { JsonValueSchema } from "./common";

export const WorkItemReviewPolicySchema = z.enum([
	"none",
	"check",
	// Older name for "check": accepted, then stored and handled as "check".
	"review",
	"approval",
]);
export type WorkItemReviewPolicy = z.infer<typeof WorkItemReviewPolicySchema>;

export const WorkVerificationMethodSchema = z.enum([
	"none",
	"self",
	"check",
	"review",
	"approval",
]);
export type WorkVerificationMethod = z.infer<
	typeof WorkVerificationMethodSchema
>;

export const WorkVerificationOutcomesInputSchema = z
	.object({
		since: z.iso.datetime(),
		until: z.iso.datetime(),
		projectId: z.uuid().optional(),
	})
	.refine(({ since, until }) => {
		const duration = Date.parse(until) - Date.parse(since);
		return duration > 0 && duration <= 90 * 86_400_000;
	}, "Choose a completion window of up to 90 days");

export const WorkVerificationOutcomesResultSchema = z.object({
	observedAt: z.iso.datetime(),
	rows: z.array(
		z.object({
			projectId: z.string().nullable(),
			reviewPolicy: WorkItemReviewPolicySchema,
			verificationMethod: WorkVerificationMethodSchema.or(
				z.literal("unrecorded"),
			),
			completed: z.number().int().nonnegative(),
			reopened: z.number().int().nonnegative(),
			fixes: z.number().int().nonnegative(),
			incidents: z.number().int().nonnegative(),
			observedChecks: z.number().int().nonnegative(),
			observedChecksWithIncident: z.number().int().nonnegative(),
			wouldBlock: z.number().int().nonnegative(),
			wouldBlockWithIncident: z.number().int().nonnegative(),
			itemsWaitingOnPerson: z.number().int().nonnegative(),
			personWaitSeconds: z.number().int().nonnegative(),
		}),
	),
});

export const WorkItemVerificationInputSchema = z.object({ id: z.uuid() });

export const WorkItemCheckVerdictSchema = z.enum([
	"pass",
	"fail",
	"cannot_judge",
]);

export const WorkItemVerificationResultSchema = z.object({
	workItemId: z.uuid(),
	observedAt: z.iso.datetime(),
	delivery: WorkVerificationOutcomesResultSchema.shape.rows.element
		.pick({
			reviewPolicy: true,
			verificationMethod: true,
			fixes: true,
			incidents: true,
			observedChecks: true,
			personWaitSeconds: true,
		})
		.extend({
			completedAt: z.string(),
			checkVerdict: WorkItemCheckVerdictSchema.nullable(),
			reopened: z.boolean(),
		})
		.nullable(),
});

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
export type WorkItemPriority = z.infer<typeof WorkItemPrioritySchema>;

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

export const WorkItemCommentAuthorTypeSchema = z.enum([
	"user",
	"tedi",
	"external_agent",
	"system",
]);

export const WorkItemExecutorTypeSchema = z.enum(["tedi", "external_agent"]);
export type WorkItemExecutorType = z.infer<typeof WorkItemExecutorTypeSchema>;
export type WorkItemCommentAuthorType = z.infer<
	typeof WorkItemCommentAuthorTypeSchema
>;

export const WorkItemRelationTypeSchema = z.enum([
	"blocks",
	"supersedes",
	"duplicates",
	"references",
]);
export type WorkItemRelationType = z.infer<typeof WorkItemRelationTypeSchema>;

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

export const WorkItemCommentIdSchema = z.string().min(1);

export const WorkItemCommentMentionSchema = z
	.object({
		start: z.int().nonnegative(),
		end: z.int().positive(),
		tediId: z.string().min(1).max(200).optional(),
	})
	.strict();
export type WorkItemCommentMention = z.infer<
	typeof WorkItemCommentMentionSchema
>;

export const WorkItemCommentSchema = z.object({
	id: WorkItemCommentIdSchema,
	workItemId: z.uuid(),
	orgId: z.uuid(),
	authorType: WorkItemCommentAuthorTypeSchema,
	authorId: z.string().nullable(),
	body: z.string(),
	metadata: JsonRecordSchema.nullable(),
	createdAt: z.string(),
});
export type WorkItemComment = z.infer<typeof WorkItemCommentSchema>;

export const WORK_ITEM_COMMENT_PAGE_SIZE = 20;

export const WorkItemCommentCursorSchema = z.strictObject({
	at: z.string().min(1),
	id: WorkItemCommentIdSchema,
});
const WorkItemCommentPageSchema = z.object({
	comments: z
		.array(WorkItemCommentSchema)
		.max(WORK_ITEM_COMMENT_PAGE_SIZE)
		.describe("Comments in this page, in chronological order."),
	commentsNextCursor: WorkItemCommentCursorSchema.nullable().describe(
		"Pass this cursor to listComments for the next page in the same order. Null means there are no more comments in that direction.",
	),
	ownCommentIds: z
		.array(WorkItemCommentIdSchema)
		.optional()
		.describe(
			"Ids of comments on this page that the caller may edit or delete.",
		),
});
export const ListWorkItemCommentsInputSchema = z.strictObject({
	id: WorkItemIdOrPrefixSchema,
	order: z
		.enum(["newest", "oldest"])
		.optional()
		.describe(
			"Start from the newest comments by default, or use oldest to page forward from the oldest comments.",
		),
	limit: z.number().int().min(1).max(WORK_ITEM_COMMENT_PAGE_SIZE).optional(),
	cursor: WorkItemCommentCursorSchema.optional().describe(
		"The commentsNextCursor from the previous page, passed unchanged with the same order. Omit it for the first page.",
	),
});
export const ListWorkItemCommentsResultSchema =
	WorkItemCommentPageSchema.extend({
		commentCount: z
			.number()
			.int()
			.nonnegative()
			.optional()
			.describe(
				"Total comments on the Work Item, returned when paging oldest first.",
			),
	});

/**
 * Owner/admin user steering input for a bounded CMO-owned blog campaign. The server adds
 * every invariant field in the strict receipt; callers only choose the
 * campaign, exact draft ids, and expiry.
 */
export const AuthorizeOwnedChannelInputSchema = z
	.object({
		id: z.uuid(),
		campaignKey: OwnedChannelAuthorizationReceiptSchema.shape.campaignKey,
		contentIds: OwnedChannelAuthorizationReceiptSchema.shape.contentIds,
		validUntil: OwnedChannelAuthorizationReceiptSchema.shape.validUntil,
	})
	.strict();
export type AuthorizeOwnedChannelInput = z.infer<
	typeof AuthorizeOwnedChannelInputSchema
>;

export const RevokeOwnedChannelInputSchema = z
	.object({
		id: z.uuid(),
		campaignKey: OwnedChannelAuthorizationReceiptSchema.shape.campaignKey,
		reason: z.string().trim().min(1).max(2_000),
	})
	.strict();
export type RevokeOwnedChannelInput = z.infer<
	typeof RevokeOwnedChannelInputSchema
>;

export const MarketingMetricSnapshotSchema = z
	.object({
		impressions: z.number().int().nonnegative().optional(),
		searchImpressions: z.number().int().nonnegative().optional(),
		clicks: z.number().int().nonnegative().optional(),
		searchClicks: z.number().int().nonnegative().optional(),
		organicSessions: z.number().int().nonnegative().optional(),
		engagedSessions: z.number().int().nonnegative().optional(),
		signups: z.number().int().nonnegative().optional(),
	})
	.strict();
export type MarketingMetricSnapshot = z.infer<
	typeof MarketingMetricSnapshotSchema
>;

/**
 * CMO-only receipt recorded after the CMS mutation and independent readback.
 * The server re-resolves the exact owned-channel grant and creates the delayed
 * 7/28/90-day checkpoints; the caller cannot choose their ids or due dates.
 */
export const RecordOwnedChannelPublishInputSchema = z
	.object({
		id: z.uuid(),
		attemptId: z.uuid(),
		campaignKey: z.string().trim().min(1).max(128),
		contentId: z.string().trim().min(1).max(200),
		slug: z.string().trim().min(1).max(300),
		publicUrl: z.url().max(2_000),
		beforeRev: z.string().trim().min(1).max(300),
		afterRev: z.string().trim().min(1).max(300),
		beforeStatus: z.string().trim().min(1).max(100),
		afterStatus: z.literal("published"),
		publishedAt: z.iso.datetime({ offset: true }),
		hypothesis: z.string().trim().min(1).max(2_000),
		baseline: MarketingMetricSnapshotSchema,
		sourceUrls: z.array(z.url().max(2_000)).max(20).default([]),
		rollbackArtifactRef: z.string().trim().min(1).max(2_000),
		evidenceRefs: z.array(z.string().trim().min(1).max(2_000)).min(2).max(30),
	})
	.strict();
export type RecordOwnedChannelPublishInput = z.infer<
	typeof RecordOwnedChannelPublishInputSchema
>;

export const RecordDemandQualificationInputSchema = z
	.object({
		id: z.uuid(),
		attemptId: z.uuid(),
		status: z.enum(["qualified", "disqualified"]),
		evidenceRefs: z.array(z.string().trim().min(1).max(2_000)).min(1).max(30),
		summary: z.string().trim().min(1).max(2_000),
	})
	.strict();
export type RecordDemandQualificationInput = z.infer<
	typeof RecordDemandQualificationInputSchema
>;

export const MarketingEvaluationOutcomeSchema = z.enum([
	"observed",
	"zero",
	"unavailable",
]);

export const RecordMarketingEvaluationInputSchema = z
	.object({
		id: z.uuid(),
		attemptId: z.uuid(),
		outcomeStatus: MarketingEvaluationOutcomeSchema,
		observed: MarketingMetricSnapshotSchema,
		evidenceRefs: z.array(z.string().trim().min(1).max(2_000)).min(1).max(30),
		qualifiedDemandWorkItemIds: z
			.array(z.uuid())
			.max(100)
			.default([])
			.refine((ids) => new Set(ids).size === ids.length, {
				message: "qualifiedDemandWorkItemIds must be unique",
			}),
		summary: z.string().trim().min(1).max(2_000),
		unavailableReason: z.string().trim().min(1).max(1_000).optional(),
		ownerAttention: z
			.object({
				kind: z.enum(["taste", "purpose", "authority"]),
				question: z.string().trim().min(1).max(500),
			})
			.strict()
			.optional(),
	})
	.strict()
	.superRefine((value, context) => {
		if (value.outcomeStatus === "unavailable" && !value.unavailableReason) {
			context.addIssue({
				code: "custom",
				path: ["unavailableReason"],
				message: "unavailableReason is required for unavailable outcomes",
			});
		}
		if (value.outcomeStatus !== "unavailable" && value.unavailableReason) {
			context.addIssue({
				code: "custom",
				path: ["unavailableReason"],
				message: "unavailableReason is only valid for unavailable outcomes",
			});
		}
	});
export type RecordMarketingEvaluationInput = z.infer<
	typeof RecordMarketingEvaluationInputSchema
>;

export const ReviewMarketingEvaluationInputSchema = z
	.object({
		id: z.uuid(),
		accepted: z.boolean(),
		expectedResultObservedAt: z.iso.datetime(),
		evidenceRef: z.string().trim().min(1).max(2_000),
		summary: z.string().trim().min(1).max(2_000),
	})
	.strict();
export type ReviewMarketingEvaluationInput = z.infer<
	typeof ReviewMarketingEvaluationInputSchema
>;

export const WorkItemRelationSchema = z.object({
	id: z.uuid(),
	orgId: z.uuid(),
	fromWorkItemId: z.uuid(),
	toWorkItemId: z.uuid(),
	relationType: WorkItemRelationTypeSchema,
	metadata: JsonRecordSchema.nullable(),
	createdAt: z.string(),
});
export type WorkItemRelation = z.infer<typeof WorkItemRelationSchema>;

/**
 * A schedulable point in time: an ISO-8601 instant, or the ISO calendar date
 * form the board legitimately uses for a day-granularity due date.
 *
 * `dueDate`/`deadline` were plain `z.string().max(100)`, and the scheduler ranks
 * urgency with `Date.parse(item.deadline ?? item.dueDate)`
 * (`packages/db/src/queries/work-items/scheduler.ts`). Prose therefore scored
 * `NaN`, which scrambled the ranking comparator and failed
 * `WorkSchedulerReadyQueueSchema`'s `z.number().int()`, 500-ing the whole
 * ready-queue response as soon as such a row reached the returned page.
 * Production collected 555 accepted rows holding values like `today`, `now`,
 * `immediately`, `90s after run start`, and `~8 minutes after run start`.
 *
 * Date-only is deliberately kept: 1,703 accepted rows carry a well-formed
 * `YYYY-MM-DD` due date, which `Date.parse` resolves deterministically to UTC
 * midnight and the scheduler ranks correctly. Narrowing to `z.iso.datetime()`
 * alone would reject the board's dominant legitimate form.
 *
 * A relative or descriptive expression is real intent but is not a due date:
 * it belongs in `metadata`, and the resolved timestamp belongs here.
 */
export const WorkItemTimestampSchema = z.union([
	z.iso.datetime(),
	z.iso.date(),
]);

export const CreateWorkItemInputSchema = z
	.object({
		taskContract: TaskContractTermsSchema.optional(),
		executorReference: WorkExecutorReferenceSchema.optional(),
		executorModel: z
			.string()
			.trim()
			.min(1)
			.max(200)
			.optional()
			.describe(
				"Exact model the executor must run, e.g. key/aws-bedrock/us.amazon.nova-micro-v1:0 for the organization's own Amazon Bedrock key. Needs executorReference; own-key routes are checked against the organization's enabled providers and models.",
			),
		delegationDepth: z.number().int().min(0).max(10).optional(),
		maxAttempts: z.number().int().min(1).max(20).optional(),
		rootWorkItemId: z.uuid().optional(),
		rootGoal: z.string().trim().min(1).max(10_000).optional(),
		budgetShareMicros: z.number().int().min(0).max(1_000_000).optional(),
		factoryCycle: z
			.object({
				workspaceId: z.uuid(),
				blueprintRevisionId: z.uuid(),
				templateKey: z.string().regex(/^[a-z][a-z0-9_-]{0,79}$/),
				cycleKey: z.string().trim().min(1).max(200),
				sourceRefs: z
					.array(
						z
							.object({
								uri: z.string().trim().min(1).max(2_000),
								revision: z.string().trim().min(1).max(200),
							})
							.strict(),
					)
					.min(1)
					.max(50),
			})
			.strict()
			.optional()
			.describe(
				"Derive proposed Work from an installed, pinned factory Blueprint. Same workspace/cycle key replays one Work Item; changed inputs conflict. Never grants execution authority.",
			),
		factoryCard: z
			.object({
				cardSheetId: z.uuid(),
				row: z.number().int().min(0).max(100_000),
			})
			.strict()
			.optional()
			.describe(
				"The factory card this Work carries out (a run_skill Do it's cardSheetId and row). The server reads the card and its source and stores the card's decision envelope as metadata.decisionDeck.",
			),
		title: z.string().trim().min(1).max(500),
		description: z.string().max(10000).optional(),
		workKind: WorkItemKindSchema.default("other"),
		riskLevel: WorkItemRiskLevelSchema.default("medium"),
		reviewPolicy: WorkItemReviewPolicySchema.optional().describe(
			"Post-hand-in policy. Defaults to none for low and medium risk, which complete when they land and are checked later by the production verification pass, and approval for high or critical risk. Set check only when this Work must wait for an independent check before it completes.",
		),
		approvalReviewerId: z
			.string()
			.min(1)
			.max(300)
			.optional()
			.describe(
				"Person responsible for approval after hand-in. Defaults to the accountable person.",
			),
		requiredCapabilities: z
			.array(z.string().min(1).max(200))
			.max(100)
			.default([]),
		requiredAuthorities: z
			.array(z.string().min(1).max(200))
			.max(100)
			.default([]),
		accountableOwnerType: WorkItemOwnerTypeSchema.optional().describe(
			"Who answers for the Work; provide it together with accountableOwnerId. Omit both owner fields and a person who creates Work answers for it; for an external agent, the person it acts for or who registered it. An external agent with no verified accountable person must name an owner here — creation is refused without one, because acceptance needs an owner and only a person can assign one later. Work a tedi proposes names nobody.",
		),
		accountableOwnerId: z.string().max(300).optional(),
		stewardType: WorkItemOwnerTypeSchema.optional(),
		stewardId: z.string().max(300).optional(),
		priority: WorkItemPrioritySchema.default("normal"),
		objectiveId: z
			.uuid()
			.optional()
			.describe(
				"Purpose, one of: this objective; a projectId or parentWorkItemId already linked to an objective; or workClass.",
			),
		workClass: WorkItemClassSchema.optional().describe(
			"maintenance, incident or hygiene: the purpose when no objective applies; ignored when the project or parent has one. Defaults to maintenance in a projectId without an objective.",
		),
		purposeExceptionExpiresAt: z.iso
			.datetime()
			.optional()
			.describe(
				"Expiry of an operational workClass: in the future and at most 30 days ahead. Defaults to 7 days.",
			),
		projectId: z.uuid().optional(),
		parentWorkItemId: z.uuid().optional(),
		blockedByWorkItemIds: z
			.array(z.uuid())
			.max(20)
			.optional()
			.describe(
				"For child Work, queue it until these predecessors finish; dependencies are stored before dispatch.",
			),
		sourceSessionKey: z.string().max(500).optional(),
		sourceIntentId: z.string().max(500).optional(),
		dueDate: WorkItemTimestampSchema.optional(),
		deadline: WorkItemTimestampSchema.optional(),
		startAt: z.iso
			.datetime()
			.optional()
			.describe(
				"Optional start date. Runners are not handed the Work before it, and readiness reports not_before until then.",
			),
		durationDays: z
			.number()
			.int()
			.positive()
			.max(3650)
			.optional()
			.describe("Optional positive calendar-day duration."),
		provenance: BoundedJsonObjectSchema.optional(),
		metadata: z
			.object({
				requiredCapabilities: runnerCapabilitiesSchema
					.optional()
					.describe(
						"Abilities required of the selected route. Executor permissions are checked separately at admission.",
					),
			})
			.catchall(JsonValueSchema)
			.superRefine((value, context) => {
				for (const issue of BoundedJsonObjectSchema.safeParse(value).error
					?.issues ?? [])
					context.addIssue({ code: "custom", message: issue.message });
			})
			.optional(),
	})
	.strict();
export type CreateWorkItemInput = z.infer<typeof CreateWorkItemInputSchema>;

export const UpdateWorkItemInputSchema = CreateWorkItemInputSchema.extend({
	workKind: CreateWorkItemInputSchema.shape.workKind.removeDefault(),
	riskLevel: CreateWorkItemInputSchema.shape.riskLevel.removeDefault(),
	requiredCapabilities:
		CreateWorkItemInputSchema.shape.requiredCapabilities.removeDefault(),
	requiredAuthorities:
		CreateWorkItemInputSchema.shape.requiredAuthorities.removeDefault(),
	priority: CreateWorkItemInputSchema.shape.priority.removeDefault(),
})
	.partial()
	.extend({
		id: z.uuid(),
		disposition: z.never().optional(),
	});
export type UpdateWorkItemInput = z.infer<typeof UpdateWorkItemInputSchema>;

// =============================================================================
// Work Item subtree + rollup outputs
// =============================================================================

export const WorkItemSubtreeNodeSchema = z.object({
	id: z.string(),
	title: z.string(),
	disposition: WorkItemDispositionSchema,
	parentWorkItemId: z.string().nullable(),
	depth: z.number(),
});
export type WorkItemSubtreeNode = z.infer<typeof WorkItemSubtreeNodeSchema>;

export const WorkItemSubtreeSchema = z.object({
	root: WorkItemSubtreeNodeSchema,
	nodes: z.array(WorkItemSubtreeNodeSchema),
	edges: z.array(z.object({ parentId: z.string(), childId: z.string() })),
	truncated: z.boolean(),
});
export type WorkItemSubtreeOutput = z.infer<typeof WorkItemSubtreeSchema>;

export const WorkItemRollupTotalsSchema = z.object({
	total: z.number(),
	byDisposition: z.record(z.string(), z.number()),
	byWorkKind: z.record(z.string(), z.number()),
	percentDone: z.number(),
	aggregateDisposition: WorkItemAggregateDispositionSchema,
	distinctExecutors: z.array(
		z.object({ type: WorkItemExecutorTypeSchema, id: z.string() }),
	),
});

export const WorkItemRollupSchema = WorkItemRollupTotalsSchema.extend({
	rootId: z.string(),
	truncated: z.boolean(),
});
export type WorkItemRollupOutput = z.infer<typeof WorkItemRollupSchema>;

// =============================================================================
// Relations edges — the dependency-graph read (node-edge DAG lens).
// =============================================================================

export const WorkItemRelationEdgeSchema = z.object({
	id: z.string(),
	fromWorkItemId: z.string(),
	toWorkItemId: z.string(),
	relationType: WorkItemRelationTypeSchema,
	createdAt: z.string(),
});
export type WorkItemRelationEdge = z.infer<typeof WorkItemRelationEdgeSchema>;

export const ListWorkItemRelationsInputSchema = z.object({
	projectId: z.uuid().optional(),
	workItemId: z.uuid().optional(),
	limit: z.number().int().min(1).max(5000).optional(),
	offset: z.number().int().min(0).optional(),
});
export type ListWorkItemRelationsInput = z.infer<
	typeof ListWorkItemRelationsInputSchema
>;

export const ListWorkItemRelationsResultSchema = z.object({
	relations: z.array(WorkItemRelationEdgeSchema),
	truncated: z.boolean(),
});

// ── Source graph ─────────────────────────────────────────────────────────────

export const WorkItemSourceKindSchema = z.enum([
	"document",
	"thread",
	"message",
	"file",
	"record",
	"page",
	"other",
]);

export const WorkItemSourceStateSchema = z.enum([
	"current",
	"changed",
	"missing",
	"tombstoned",
]);

export const WorkItemSourceSchema = z.object({
	id: z.string(),
	orgId: z.string(),
	projectId: z.string().nullable(),
	workItemId: z.string().nullable(),
	provider: z.string(),
	externalId: z.string(),
	kind: WorkItemSourceKindSchema,
	externalUrl: z.string().nullable(),
	title: z.string().nullable(),
	contentHash: z.string().nullable(),
	state: WorkItemSourceStateSchema,
	lastCheckedAt: z.string().nullable(),
	lastChangedAt: z.string().nullable(),
	missingSinceAt: z.string().nullable(),
	tombstonedAt: z.string().nullable(),
	attributedTo: z.string().nullable(),
	metadata: JsonRecordSchema.nullable(),
	createdAt: z.string(),
	updatedAt: z.string().nullable(),
});

const SOURCE_METADATA_MAX_CHARS = 16_384;

export const AttachWorkItemSourceInputSchema = z
	.object({
		projectId: z
			.uuid()
			.optional()
			.describe(
				"Project to attach the source to. Required if workItemId is omitted.",
			),
		workItemId: z
			.uuid()
			.optional()
			.describe(
				"Work Item to attach the source to. Required if projectId is omitted.",
			),
		provider: z
			.string()
			.min(1)
			.max(100)
			.describe("Name of the provider that owns the source."),
		externalId: z
			.string()
			.min(1)
			.max(500)
			.describe("Stable ID of the source within its provider."),
		kind: WorkItemSourceKindSchema.optional().describe(
			"Type of external source.",
		),
		externalUrl: z
			.url()
			.max(2000)
			.optional()
			.describe("URL for opening the source at its provider."),
		title: z
			.string()
			.max(500)
			.optional()
			.describe("Display title of the source."),
		contentHash: z
			.string()
			.max(200)
			.optional()
			.describe(
				"Caller-computed digest of the source content. Tedix compares it for changes without interpreting it.",
			),
		metadata: JsonRecordSchema.refine(
			(value) => JSON.stringify(value).length <= SOURCE_METADATA_MAX_CHARS,
			`Metadata must stay under ${SOURCE_METADATA_MAX_CHARS} characters when serialized`,
		)
			.optional()
			.describe(
				"Additional attributes of the source; omit the source content.",
			),
	})
	.refine((v) => Boolean(v.projectId || v.workItemId), {
		message: "A source must attach to a project, a work item, or both.",
	});
export type AttachWorkItemSourceInput = z.infer<
	typeof AttachWorkItemSourceInputSchema
>;

export const AttachWorkItemSourceResultSchema = z.object({
	source: WorkItemSourceSchema,
});

export const ListWorkItemSourcesInputSchema = z.object({
	projectId: z.uuid().optional().describe("Filter by the attached project."),
	workItemId: z.uuid().optional().describe("Filter by the attached Work Item."),
	provider: z
		.string()
		.max(100)
		.optional()
		.describe("Filter by source provider name."),
	includeTombstoned: z
		.boolean()
		.optional()
		.describe("Include tombstoned sources, which are excluded by default."),
	limit: z
		.number()
		.int()
		.min(1)
		.max(500)
		.optional()
		.describe("Maximum sources to return per page (default 100, maximum 500)."),
	offset: z
		.number()
		.int()
		.min(0)
		.optional()
		.describe("Number of matching sources to skip (default 0)."),
});
export type ListWorkItemSourcesInput = z.infer<
	typeof ListWorkItemSourcesInputSchema
>;

export const ListWorkItemSourcesResultSchema = z.object({
	data: z.array(WorkItemSourceSchema),
	pagination: z.object({
		limit: z.number(),
		offset: z.number(),
		total: z.number(),
		hasMore: z.boolean(),
	}),
	freshness: z.object({
		byState: z.record(z.string(), z.number()),
		total: z.number(),
		oldestCheckedAt: z.string().nullable(),
		neverChecked: z.number(),
	}),
});

export const ReconcileWorkItemSourcesInputSchema = z.object({
	provider: z
		.string()
		.min(1)
		.max(100)
		.describe("Name of the source provider being reconciled."),
	projectId: z
		.uuid()
		.optional()
		.describe("Limit the search for newly missing sources to this project."),
	seenExternalIds: z
		.array(z.string().max(500))
		.max(2000)
		.describe(
			"Every external ID seen for this provider and, if specified, project (maximum 2000 IDs). Omitted sources are marked missing. Skip reconciliation if the full set cannot be supplied.",
		),
	graceHours: z
		.number()
		.int()
		.min(1)
		.max(720)
		.optional()
		.describe(
			"Hours a source may stay missing before it is tombstoned (default 72; pass 168 for one week).",
		),
	dryRun: z
		.boolean()
		.optional()
		.describe(
			"Return current freshness without marking or tombstoning sources.",
		),
});
export type ReconcileWorkItemSourcesInput = z.infer<
	typeof ReconcileWorkItemSourcesInputSchema
>;

export const ReconcileWorkItemSourcesResultSchema = z.object({
	markedMissing: z.number(),
	tombstoned: z.array(z.string()),
	dryRun: z.boolean(),
	freshness: z.object({
		byState: z.record(z.string(), z.number()),
		total: z.number(),
		oldestCheckedAt: z.string().nullable(),
		neverChecked: z.number(),
	}),
});

export const StewardCloseoutTargetsSchema = z
	.array(
		z.strictObject({
			id: z.uuid(),
			expectedWorkItemVersion: z.number().int().positive(),
			repositoryTargetId: z.string().trim().min(1).max(300),
		}),
	)
	.min(1)
	.max(8)
	.refine(
		(targets) =>
			new Set(targets.map((target) => target.id)).size === targets.length,
		"Closeout targets must be unique",
	);
export type StewardCloseoutTargets = z.infer<
	typeof StewardCloseoutTargetsSchema
>;

export const NativeStewardCloseoutProofSchema = z.strictObject({
	homeRunId: z.string().min(1).max(500),
	runId: z.string().min(1).max(500),
	linkedWorkItemId: z.uuid(),
	expectedWorkItemVersion: z.number().int().positive(),
});
export type NativeStewardCloseoutProof = z.infer<
	typeof NativeStewardCloseoutProofSchema
>;
export const NativeStewardCloseoutInputSchema = z.strictObject({
	id: z.literal("native-steward-closeout"),
	nativeStewardCloseout: NativeStewardCloseoutProofSchema.extend({
		id: z.uuid(),
	}).strict(),
});
export type NativeStewardCloseoutInput = z.infer<
	typeof NativeStewardCloseoutInputSchema
>;
export const PublicGetWorkItemInputSchema = z.object({
	nativeStewardCloseout: z.never().optional(),
	view: z
		.enum(["item", "comments"])
		.optional()
		.describe(
			"Return only the Work Item, or the item with its newest page of comments. Omit for related Work, evidence, project, and permissions.",
		),
	id: WorkItemIdOrPrefixSchema,
});
export const GetWorkItemInputSchema = z.union([
	PublicGetWorkItemInputSchema,
	NativeStewardCloseoutInputSchema,
]);
export const ListWorkItemAttemptsInputSchema = z.union([
	z.object({
		nativeStewardCloseout: z.never().optional(),
		id: WorkItemIdOrPrefixSchema,
		cursor: WorkFactoryProjectionCursorSchema.optional().describe(
			"Opaque attempt-ledger cursor; omit to read the newest bounded page.",
		),
		limit: z.number().int().min(1).max(100).default(50),
	}),
	NativeStewardCloseoutInputSchema,
]);
/** Human closeout of an independent Check or Work waiting for one. */
export function workCompletionNeedsCheckNote(
	item: Pick<
		WorkItem,
		| "metadata"
		| "handedInAt"
		| "reviewPolicy"
		| "reviewOfWorkItemId"
		| "riskLevel"
	>,
): boolean {
	return (
		item.metadata?.reviewStep === "check" ||
		(!item.reviewOfWorkItemId &&
			item.riskLevel !== "critical" &&
			item.metadata?.destructive !== true &&
			!!item.handedInAt &&
			(item.reviewPolicy === "check" || item.reviewPolicy === "review"))
	);
}

export const CompleteWorkItemInputSchema = z.union([
	z.object({
		id: z.uuid(),
		nativeStewardCloseout: z.never().optional(),
		note: z.string().trim().min(1).max(4000).optional(),
		expectedHandInVersion: z.never().optional(),
	}),
	z.object({
		id: z.uuid(),
		nativeStewardCloseout: z.never().optional(),
		note: z.never().optional(),
		expectedHandInVersion: z.number().int().positive(),
	}),
	NativeStewardCloseoutInputSchema,
]);

export const SendBackWorkHandInInputSchema = z.object({
	id: z.uuid(),
	expectedHandInVersion: z.number().int().positive(),
	reason: z.string().trim().min(1).max(4000),
});

export const GetWorkItemResultSchema = WorkItemCommentPageSchema.extend({
	workItem: WorkItemSchema,
	relationPage: ListWorkItemRelationsResultSchema.optional().describe(
		"The newest outgoing Work Item relations.",
	),
	canComplete: z
		.boolean()
		.optional()
		.describe(
			"Whether the signed-in user may mark this accepted Work Item complete.",
		),
	canDecideEscalatedReview: z
		.boolean()
		.optional()
		.describe(
			"Whether this Work Item waits on an escalated Check decision that the signed-in user, its accountable owner, may make.",
		),
	canRequestCheck: z
		.boolean()
		.optional()
		.describe(
			"Whether the signed-in owner or admin may request an independent Check of this completed Work Item.",
		),
	project: z
		.object({
			id: z.string(),
			name: z.string(),
			description: z.string().nullable(),
		})
		.nullable()
		.describe(
			"The Work Item's project brief (projects.description), so a fresh session reads its purpose without a search. Null when the item has no project.",
		),
	epics: z
		.array(WorkCaseSchema)
		.describe("Epics this Work Item is attached to, newest first."),
	commentCount: z
		.number()
		.int()
		.nonnegative()
		.nullable()
		.describe("Total comments on the Work Item. Null for the item-only view."),
	checklistStates: z
		.array(z.object({ key: z.string(), checked: z.boolean() }))
		.optional()
		.describe(
			"Latest saved checklist states, including updates from older comments.",
		),
	evidence: z.array(ResolvedWorkEvidenceSchema),
	evidenceNextCursor: WorkFactoryProjectionCursorSchema.nullable().describe(
		"Null when the exact Work Item evidence ledger has no further bounded page.",
	),
});
export type GetWorkItemResult = z.infer<typeof GetWorkItemResultSchema>;

export const ListWorkItemAttemptsResultSchema = z.object({
	data: z.array(WorkAttemptSchema),
	nextCursor: WorkFactoryProjectionCursorSchema.nullable().describe(
		"Null when the Work Item has no further attempt page.",
	),
});
export type ListWorkItemAttemptsResult = z.infer<
	typeof ListWorkItemAttemptsResultSchema
>;

export const SetWorkItemParentInputSchema = z.object({
	id: z.uuid(),
	parentWorkItemId: z.uuid().nullable(),
	expectedWorkItemVersion: z.number().int().positive().optional(),
});

export const RemoveWorkRelationInputSchema = z.object({
	workItemId: z.uuid(),
	relatedWorkItemId: z.uuid(),
	kind: WorkItemRelationTypeSchema,
});
