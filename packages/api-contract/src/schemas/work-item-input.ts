import { TaskRepeatSchema } from "../utils/task-repeat";
import * as z from "zod";
import { TaskContractTermsSchema } from "./task-contract-terms";
import {
	WorkItemClassSchema,
	WorkItemPrioritySchema,
} from "./work-item-record";
import { WorkItemReviewPolicySchema } from "./work-item-verification";
import {
	WorkItemKindSchema,
	WorkItemOwnerTypeSchema,
	WorkItemRiskLevelSchema,
} from "@tedix/api-contract/schemas/work-item-fields";
import { WorkExecutorReferenceSchema } from "@tedix/api-contract/schemas/work-attempts";
import { runnerCapabilitiesSchema } from "./runner-routing";
import { BoundedJsonObjectSchema } from "./bounded-json";
import { JsonValueSchema } from "./common";

/**
 * A schedulable point in time: an ISO-8601 instant, or the ISO calendar date
 * form the board legitimately uses for a day-granularity due date.
 *
 * `dueDate`/`deadline` were plain `z.string().max(100)`, and the scheduler ranks
 * urgency with `Date.parse(item.deadline ?? item.dueDate)`
 * (now in `packages/db/src/queries/work-items/scheduler-readiness.ts`). Prose therefore scored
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
		idempotencyKey: z
			.string()
			.trim()
			.min(1)
			.max(200)
			.optional()
			.describe(
				"One task per key from the same caller. Send the same key again when the answer was lost: the task already saved comes back and nothing new is created. Use a new key for a different task.",
			),
		description: z.string().max(10000).optional(),
		sourceDocumentId: z
			.uuid()
			.optional()
			.describe(
				"Attach a readable Tedix document as the source of a new standalone task.",
			),
		sourceDocumentTaskKey: z
			.string()
			.trim()
			.min(1)
			.max(200)
			.optional()
			.describe(
				"Create or reuse one task across callers for this workspace, sourceDocumentId and key. Requires workspaceId and sourceDocumentId. A contract notice uses contract-notice:YYYY-MM-DD.",
			),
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
		workspaceId: z
			.uuid()
			.optional()
			.describe(
				"Add a standalone task to this workspace without linking a project.",
			),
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
		repeats: TaskRepeatSchema.optional().describe(
			"Only for a task a person does. dueDate is its first due day. To have a tedi do a finished task again, use repeat_work_item.",
		),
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

export const UpdateWorkItemInputSchema = CreateWorkItemInputSchema.omit({
	idempotencyKey: true,
	sourceDocumentId: true,
})
	.extend({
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

export const RestoreWorkFilingInputSchema = z.strictObject({
	id: z.uuid(),
	expectedWorkItemVersion: z.number().int().positive(),
	projectId: z.uuid().nullable(),
	objectiveId: z.uuid().nullable(),
	workClass: WorkItemClassSchema.nullable(),
	purposeExceptionExpiresAt: z.iso.datetime().nullable(),
});
