/**
 * Work Items Contract
 *
 * Provider-neutral issue/work coordination for tedis and humans. External task
 * tools are projections; Work Items are the canonical Tedix object.
 */

import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { baseErrors } from "../errors";
import {
	AgentReviewReceiptSchema,
	FileAgentReviewInputSchema,
} from "../schemas/agent-review";
import { PaginationMetaSchema } from "../schemas/common";
import {
	RequestWorkPlatformApprovalSchema,
	WorkPlatformApprovalResultSchema,
} from "../schemas/work-platform-approval";
import {
	WorkDashboardScopeSchema,
	WorkLeadTimeSchema,
} from "../schemas/os-work-dashboard";
import {
	AuthorizeOwnedChannelInputSchema,
	RevokeOwnedChannelInputSchema,
} from "../schemas/work-item-marketing";
import {
	CompleteWorkItemInputSchema,
	GetWorkItemInputSchema,
	GetWorkItemResultSchema,
	RemoveWorkRelationInputSchema,
	SendBackWorkHandInInputSchema,
	SetWorkItemParentInputSchema,
} from "../schemas/work-item-detail";
import { CreateWorkItemInputSchema } from "../schemas/work-item-input";
import {
	ListWorkItemCommentsInputSchema,
	ListWorkItemCommentsResultSchema,
	WorkItemCommentIdSchema,
	WorkItemCommentMentionSchema,
	WorkItemCommentSchema,
} from "../schemas/work-item-comments";
import {
	WorkItemClassSchema,
	WorkItemRelationTypeSchema,
	WorkItemSchema,
} from "../schemas/work-item-record";
import { ListWorkItemsInputSchema } from "../schemas/work-item-list-input";
import { WorkItemRelationSchema } from "../schemas/work-item-graph";
import {
	WorkItemVerificationInputSchema,
	WorkItemVerificationResultSchema,
	WorkVerificationOutcomesInputSchema,
	WorkVerificationOutcomesResultSchema,
} from "../schemas/work-item-verification";
import {
	DelegationAutonomyFeedbackInputSchema,
	DelegationAutonomyFeedbackResultSchema,
	WorkEventSchema,
} from "@tedix/api-contract/schemas/work-activity";
import {
	GetAgentScorecardInputSchema,
	GetAgentScorecardResultSchema,
	GetAttemptOutcomeSummaryInputSchema,
	GetAttemptOutcomeSummaryResultSchema,
} from "@tedix/api-contract/schemas/work-agent-metrics";
import {
	ListWorkAttemptProjectionInputSchema,
	ListWorkAttemptProjectionResultSchema,
	ListWorkRecoveryProjectionInputSchema,
	ListWorkRecoveryProjectionResultSchema,
	WorkQueueReadinessCursorSchema,
	WorkItemReadinessProjectionSchema,
} from "@tedix/api-contract/schemas/work-factory-projections";
import { WorkAttemptSummarySchema } from "@tedix/api-contract/schemas/work-attempts";
import { WorkCaseSchema } from "@tedix/api-contract/schemas/work-cases";
import { WorkItemKindSchema } from "@tedix/api-contract/schemas/work-item-fields";
import {
	WorkListReadinessCountsSchema,
	WorkListReadinessSchema,
} from "@tedix/api-contract/schemas/work-readiness";
import { CARD_SECRET_MESSAGE, containsCardSecret } from "../utils/card-secrets";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { workItemCliProcedures } from "@tedix/api-contract/contracts/work-items-cli";
import { workItemCasesProcedures } from "@tedix/api-contract/contracts/work-items-cases";
import { workItemGraphProcedures } from "@tedix/api-contract/contracts/work-items-graph";
import { workItemAdmissionProcedures } from "@tedix/api-contract/contracts/work-items-admission";
import { workItemTriageProcedures } from "@tedix/api-contract/contracts/work-items-triage";
import { workItemAttemptsProcedures } from "@tedix/api-contract/contracts/work-items-attempts";
import { workItemActivityProcedures } from "./work-items-activity";
import { workItemAttemptLeaseProcedures } from "./work-items-attempt-leases";
import { workItemAttemptRepositoryProcedures } from "./work-items-attempt-repository";
import { workItemAttemptRunProcedures } from "./work-items-attempt-runs";

const JsonRecordSchema = z.record(z.string(), z.unknown());

/**
 * A list row is a Work Item plus the Attempt currently holding it, when one
 * exists. Kept separate from `WorkItemSchema` on purpose: `create` and
 * `getById` return a Work Item as it is stored, and holding is a property of
 * the moment, not of the record.
 *
 * `null` means there is no canonical Attempt.
 */
export const WorkItemListRowSchema = WorkItemSchema.extend({
	attemptGrantCount: z
		.number()
		.int()
		.nonnegative()
		.optional()
		.describe(
			"Owner-granted Attempt retries. Always present on `dispatchReadyOnly` rows; omitted otherwise.",
		),
	readiness: WorkListReadinessSchema.nullable().optional(),
	epics: z.array(WorkCaseSchema.pick({ id: true, title: true })).optional(),
	blockers: z.array(WorkItemSchema.pick({ id: true, title: true })).optional(),
	firstAttemptStartedAt: z.string().nullable().optional(),
	reviewExecutorId: z.string().nullable().optional(),
	projectName: z
		.string()
		.nullable()
		.optional()
		.describe(
			"Name of the row's project. Null when the row has no project or its project is not in this organization.",
		),
	runCost: z
		.object({
			usd: z
				.number()
				.nonnegative()
				.nullable()
				.describe(
					"The runners' estimates added up. Null when no finished run reported one.",
				),
			runs: z.number().int().nonnegative(),
			unreported: z
				.number()
				.int()
				.nonnegative()
				.describe("Finished runs that reported no cost; the total is a floor."),
		})
		.optional()
		.describe(
			"What this Work Item's finished runs cost together. Present when includeCost is set; runs still in progress are not counted.",
		),
	latestAttempt: WorkAttemptSummarySchema.nullable().describe(
		"Latest canonical Attempt summary. Null means no Attempt. A succeeded Attempt is not Work completion.",
	),
	activeAttempt: z
		.object({
			attemptId: z.string(),
			executorType: z.string(),
			executorId: z.string(),
			agentSession: z
				.string()
				.nullable()
				.describe(
					"External coding-harness session key (`codex:…`, `claude-code:…`). Null when the holder is not an external agent: a tedi and a service-binding executor hold an Attempt under their own identity and mint no session key, so `external_session_key` is null for them by design.",
				),
			startedAt: z.string(),
			heartbeatAt: z.string(),
			expiresAt: z
				.string()
				.nullable()
				.describe(
					"When this Attempt's lease lapses. Null for an Attempt that carries no expiry — the column is nullable and a lease is stamped at admission, so a queued Attempt can be live and unexpiring. Absence is not an expired lease; compare `heartbeatAt` instead.",
				),
		})
		.nullable()
		.optional()
		.describe(
			"The Attempt currently holding this Work Item, or null when none does. Live means runtime state queued, running, waiting or retrying.",
		),
});

export const workItemsContract = oc
	.route({ tags: ["work-items"], prefix: "/work-items" })
	.errors(baseErrors)
	.router({
		recordDelegationAutonomyFeedback: oc
			.route({
				method: "POST",
				path: "/delegation-autonomy-feedback",
				summary: "Ask before this class of delegation in future",
				mcp: { scope: "mcp:work.write" },
			})
			.input(DelegationAutonomyFeedbackInputSchema)
			.output(DelegationAutonomyFeedbackResultSchema),
		fileAgentReview: oc
			.route({
				mcp: { endpointScope: "mcp:work.write" },
				method: "POST",
				path: "/agent-reviews",
				summary: "File a private agent review",
			})
			.input(FileAgentReviewInputSchema)
			.output(AgentReviewReceiptSchema),
		...workItemCliProcedures,

		authorizeOwnedChannel: oc
			.route({
				method: "POST",
				path: "/{id}/owned-channel/authorize",
				summary: "Authorize bounded owned-channel publishing",
				mcp: {
					tool: "authorize_owned_channel",
					kind: "destructive",
					scope: "mcp:work.write",
				},
			})
			.input(AuthorizeOwnedChannelInputSchema)
			.output(WorkEventSchema),
		revokeOwnedChannel: oc
			.route({
				method: "POST",
				path: "/{id}/owned-channel/revoke",
				summary: "Revoke owned-channel publishing",
				mcp: {
					tool: "revoke_owned_channel",
					kind: "destructive",
					scope: "mcp:work.admin",
				},
			})
			.input(RevokeOwnedChannelInputSchema)
			.output(WorkEventSchema),
		create: oc
			.route({
				method: "POST",
				path: "" as `/${string}`,
				summary: "Create Work Item",
				successStatus: 201,
			})
			.input(CreateWorkItemInputSchema)
			.output(WorkItemSchema),

		list: oc
			.route({
				method: "GET",
				path: "" as `/${string}`,
				summary: "List Work Items",
			})
			.input(ListWorkItemsInputSchema.optional())
			.output(
				z.object({
					data: z.array(WorkItemListRowSchema),
					pagination: PaginationMetaSchema,
					readinessCounts: WorkListReadinessCountsSchema.optional(),
					readyByProject: z
						.array(
							z.object({
								projectId: z.uuid().nullable(),
								ready: z.number().int().positive(),
							}),
						)
						.optional()
						.describe(
							"The ready count broken down by project from the same readiness scan.",
						),
				}),
			),

		listReadinessProjection: oc
			.route({
				method: "GET",
				path: "/queue/readiness",
				summary: "List bounded Work queue readiness",
				description:
					"List readiness for accepted Work Items. Filter the queue by project or Work kind, use cursor to continue a page, or pass workItemIds to read specific items.",
				mcp: {
					tool: "list_work_queue_readiness",
					renameFrom: "list_readiness_projection",
					scope: "mcp:work.read",
				},
			})
			.input(
				z
					.strictObject({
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
							.describe(
								"Read exactly these accepted Work Items; the cursor is ignored.",
							),
						limit: z
							.number()
							.int()
							.min(1)
							.max(50)
							.default(25)
							.describe(
								"Maximum number of readiness rows per queue page: 50 (default: 25).",
							),
					})
					.optional(),
			)
			.output(
				z
					.object({
						data: z.array(WorkItemReadinessProjectionSchema).max(50),
						nextCursor: WorkQueueReadinessCursorSchema.nullable().describe(
							"Null when the accepted Work queue has no further bounded page.",
						),
						hasMore: z.boolean(),
						observedAt: z.iso.datetime(),
					})
					.strict(),
			),

		...workItemCasesProcedures,

		getById: oc
			.route({
				method: "GET",
				path: "/{id}",
				summary: "Get Work Item",
			})
			.input(GetWorkItemInputSchema)
			.output(GetWorkItemResultSchema),

		listComments: oc
			.route({
				method: "GET",
				path: "/{id}/comments",
				summary: "Read a page of Work Item comments",
				description:
					"Start with the newest comments by default. Use order oldest to start with the oldest comments. Pass commentsNextCursor with the same order to continue.",
				mcp: {
					tool: "list_work_item_comments",
					kind: "read",
					scope: "mcp:work.read",
				},
			})
			.input(ListWorkItemCommentsInputSchema)
			.output(ListWorkItemCommentsResultSchema),

		getMany: oc
			.route({
				method: "POST",
				path: "/batch-read",
				summary: "Read several Work Items",
				description:
					"Read up to 50 canonical Work Item IDs in one call. Returns each accessible item once, in request order, and missingIds for absent or out-of-organization IDs. Does not include comments or evidence.",
				mcp: { tool: "get_work_items", kind: "read", scope: "mcp:work.read" },
			})
			.input(z.strictObject({ ids: z.array(z.uuid()).min(1).max(50) }))
			.output(
				z.object({
					items: z.array(WorkItemSchema),
					missingIds: z.array(z.uuid()),
				}),
			),

		...workItemGraphProcedures,

		getAgentScorecard: oc
			.route({
				method: "GET",
				path: "/factory/agent-scorecard",
				summary: "Compare tedi and runner activity over 24 hours",
				mcp: { tool: "get_agent_scorecard", scope: "mcp:work.read" },
			})
			.input(GetAgentScorecardInputSchema)
			.output(GetAgentScorecardResultSchema),

		getAttemptOutcomeSummary: oc
			.route({
				method: "GET",
				path: "/factory/attempt-outcomes",
				summary:
					"Outcome rate, cost and time per task kind and Attempt settings",
				mcp: { scope: "mcp:work.read" },
			})
			.input(GetAttemptOutcomeSummaryInputSchema)
			.output(GetAttemptOutcomeSummaryResultSchema),

		getVerificationOutcomes: oc
			.route({
				method: "GET",
				path: "/factory/verification-outcomes",
				summary:
					"Read Work verification, later outcomes and time waiting on people",
				mcp: { scope: "mcp:work.read" },
			})
			.input(WorkVerificationOutcomesInputSchema)
			.output(WorkVerificationOutcomesResultSchema),

		getItemVerificationOutcomes: oc
			.route({
				method: "GET",
				path: "/{id}/verification",
				summary: "Read a Work Item's Check verdict and later outcomes",
				mcp: {
					tool: "get_work_item_verification_outcomes",
					scope: "mcp:work.read",
				},
			})
			.input(WorkItemVerificationInputSchema)
			.output(WorkItemVerificationResultSchema),

		getLeadTime: oc
			.route({
				method: "GET",
				path: "/lead-time",
				summary:
					"Read median Work lead time for the last two seven-day periods",
				mcp: { scope: "mcp:work.read" },
			})
			.input(WorkDashboardScopeSchema)
			.output(WorkLeadTimeSchema),

		listAttemptProjection: oc
			.route({
				method: "GET",
				path: "/factory/attempts",
				summary: "List org-wide Work attempts",
				mcp: { scope: "mcp:work.read" },
			})
			.input(ListWorkAttemptProjectionInputSchema)
			.output(ListWorkAttemptProjectionResultSchema),

		listRecoveryProjection: oc
			.route({
				method: "GET",
				path: "/factory/recovery",
				summary: "List Work recovery signals",
				mcp: { workNamespaceReadOnly: true, scope: "mcp:work.read" },
			})
			.input(ListWorkRecoveryProjectionInputSchema)
			.output(ListWorkRecoveryProjectionResultSchema),

		decideEscalatedReview: oc
			.route({
				method: "POST",
				path: "/{id}/escalated-review-decision",
				summary:
					"Close an escalated hand-in or request one more independent Check",
				description:
					"The accountable owner records a reason and chooses what to do after an independent Check following a rethink fails.",
				mcp: {
					tool: "decide_escalated_work_review",
					kind: "write",
					scope: "mcp:work.write",
				},
			})
			.input(
				z
					.strictObject({
						id: z.uuid(),
						action: z.enum(["close", "recheck"]),
						reason: z.string().trim().min(1).max(4000),
					})
					.refine(
						({ reason }) => !containsCardSecret(reason),
						CARD_SECRET_MESSAGE,
					),
			)
			.output(WorkItemSchema),

		openHistoricalCheck: oc
			.route({
				method: "POST",
				path: "/{id}/historical-check",
				summary: "Open an independent Check for a closed delivery",
				description:
					"An organization owner or admin can request a Check of a completed delivery, or replace a terminal legacy Check of that delivery. The Check records its findings without changing the existing closeout. Returns the existing Check if one is already open.",
				mcp: {
					tool: "open_historical_work_check",
					kind: "write",
					scope: "mcp:work.write",
				},
			})
			.input(
				z.strictObject({
					id: z.uuid(),
					reason: z
						.string()
						.trim()
						.min(1)
						.max(4000)
						.optional()
						.describe(
							"Why the delivery needs another Check. Saved in the source Work's activity.",
						),
				}),
			)
			.output(WorkItemSchema),

		restoreFiling: oc
			.route({
				method: "POST",
				path: "/{id}/restore-filing",
				summary: "Restore Work filing",
				description:
					"Owner/admin undo of a filing change. Writes the exact project, objective, class and exception expiry given, nulls included, behind an exact-version fence. Refused on closed Work and while an Attempt is live. Appends a work.filing_restored event holding both sides.",
				mcp: {
					tool: "restore_work_filing",
					kind: "write",
					scope: "mcp:work.write",
				},
			})
			.input(
				z.strictObject({
					id: z.uuid(),
					expectedWorkItemVersion: z.number().int().positive(),
					projectId: z.uuid().nullable(),
					objectiveId: z.uuid().nullable(),
					workClass: WorkItemClassSchema.nullable(),
					purposeExceptionExpiresAt: z.iso.datetime().nullable(),
				}),
			)
			.output(WorkItemSchema),

		...workItemAdmissionProcedures,

		...workItemTriageProcedures,

		closeoutDelegated: oc
			.route({
				method: "POST",
				path: "/{id}/delegated-closeout",

				summary: "Close a settled Work Item within a persisted Home request",
				// Home-bound native runtime action; an MCP mount cannot carry its authority.
				mcp: { hidden: true },
			})
			.input(
				z.object({
					id: z.uuid(),
					homeRunId: z.uuid(),
					runId: z.string().min(1).max(500),
					linkedWorkItemId: z.uuid(),
					sha: z.string().regex(/^[a-f\d]{40}$/i),
				}),
			)
			.output(WorkItemSchema),

		complete: oc
			.route({
				mcp: {
					tool: "complete_work_item",
					kind: "write",
					nameScopes: { complete_work_item: "mcp:work" },
				},
				method: "POST",
				path: "/{id}/complete",
				summary: "Complete Work Item",
			})
			.input(CompleteWorkItemInputSchema)
			.output(WorkItemSchema),

		sendBackHandIn: oc
			.route({
				method: "POST",
				path: "/{id}/send-back-hand-in",
				summary: "Send a Work hand-in back to its runner",
				// Sending Work back belongs to the assigned human reviewer in Tedix OS.
				mcp: { hidden: true },
			})
			.input(SendBackWorkHandInInputSchema)
			.output(WorkItemSchema),

		requestPlatformApproval: oc
			.route({
				method: "POST",
				path: "/{id}/platform-approval",
				summary: "Request platform approval for Work",
				description:
					"Ask a platform administrator to run one exact tool call for your live Work Attempt. Currently supports a single-endpoint tool schema projection with ID regeneration. This only creates the Needs you request.",
				mcp: {
					tool: "request_work_platform_approval",
					kind: "write",
					endpointScope: true,
					scope: "mcp:work.write",
				},
			})
			.input(RequestWorkPlatformApprovalSchema)
			.output(WorkPlatformApprovalResultSchema),

		addComment: oc
			.route({
				method: "POST",
				path: "/{id}/comments",
				summary: "Add Work Item comment",
				successStatus: 201,
				mcp: {
					tool: "add_work_item_comment",
					renameFrom: "add_comment",
					scope: "mcp:work.write",
				},
			})
			.input(
				z
					.strictObject({
						id: z.uuid(),
						body: z.string().min(1).max(10000),
						pickedMentions: z
							.array(WorkItemCommentMentionSchema)
							.max(5000)
							.optional()
							.describe(
								"Picker selections, ordered by start. Offsets are UTF-16 indices into body, with end exclusive. Omit tediId for a person. Only text outside these ranges is matched by name.",
							),
						observation: z
							.object({
								evidenceRef: z.string().trim().min(1).max(2_000),
								stance: z
									.enum(["corroborates", "contradicts"])
									.default("corroborates"),
							})
							.strict()
							.optional()
							.describe(
								"Explicit credential-derived observation. Ordinary comments and metadata never earn independent credit.",
							),
						requestDelegation: z
							.boolean()
							.optional()
							.describe(
								"Explicitly request executor assignment from this comment; requires specification authority. Ordinary comment text never changes assignment.",
							),
						metadata: JsonRecordSchema.optional().describe(
							'Set decisionImpact to "progress" only for routine notes that change no decision facts. Such notes do not stale cards created by the same agent; unmarked and fact-changing comments still do.',
						),
						idempotencyKey: z
							.string()
							.trim()
							.min(1)
							.max(200)
							.optional()
							.describe(
								"One comment per key on this Work Item. The first write stores the comment; a retry or a concurrent writer with the same key gets that stored comment back and posts nothing. Cannot be combined with observation or requestDelegation.",
							),
					})
					.refine(
						(value) => !containsCardSecret([value.body, value.metadata]),
						CARD_SECRET_MESSAGE,
					)
					.refine(
						({ idempotencyKey, observation, requestDelegation }) =>
							idempotencyKey === undefined ||
							(observation === undefined && requestDelegation !== true),
						{
							path: ["idempotencyKey"],
							message:
								"A keyed comment cannot carry an observation or a delegation request",
						},
					)
					.refine(
						({ body, pickedMentions }) =>
							pickedMentions === undefined ||
							pickedMentions.every(
								({ start, end }, index) =>
									start >= (pickedMentions[index - 1]?.end ?? 0) &&
									end > start + 1 &&
									end <= body.length &&
									body[start] === "@",
							),
						{
							path: ["pickedMentions"],
							message: "Invalid picked mention ranges",
						},
					),
			)
			.output(WorkItemCommentSchema),

		editComment: oc
			.route({
				method: "PATCH",
				path: "/{id}/comments/{commentId}",
				summary: "Edit your Work Item comment",
				mcp: { scope: "mcp:work.write" },
			})
			.input(
				z
					.object({
						id: z.uuid(),
						commentId: WorkItemCommentIdSchema,
						body: z.string().min(1).max(10000),
					})
					.refine(
						(value) => !containsCardSecret([value.body]),
						CARD_SECRET_MESSAGE,
					),
			)
			.output(WorkItemCommentSchema),

		deleteComment: oc
			.route({
				method: "DELETE",
				path: "/{id}/comments/{commentId}",
				summary: "Delete your Work Item comment",
				mcp: { scope: "mcp:work.write" },
			})
			.input(z.object({ id: z.uuid(), commentId: WorkItemCommentIdSchema }))
			.output(z.object({ deleted: z.literal(true) })),

		setParent: oc
			.route({
				mcp: { tool: "set_work_item_parent", kind: "write" },
				method: "POST",
				path: "/{id}/parent",
				summary: "Set or clear a Work Item parent",
			})
			.input(SetWorkItemParentInputSchema)
			.output(WorkItemSchema),

		removeRelation: oc
			.route({
				method: "DELETE",
				path: "/{workItemId}/relations",
				summary: "Remove a Work Item relation",
				mcp: {
					tool: "remove_work_relation",
					kind: "write",
					scope: "mcp:work.write",
				},
			})
			.input(RemoveWorkRelationInputSchema)
			.output(z.object({ removed: z.boolean() })),

		addRelation: oc
			.route({
				method: "POST",
				path: "/{id}/relations",
				summary: "Add Work Item relation",
				successStatus: 201,
				mcp: { tool: "add_relation", scope: "mcp:work.write" },
			})
			.input(
				z.object({
					id: z.uuid(),
					toWorkItemId: z.uuid(),
					relationType: WorkItemRelationTypeSchema,
					metadata: JsonRecordSchema.optional().describe(
						"Set requiresVerification to true on a blocks relation before destructive data steps such as dropping a table or retiring a source.",
					),
				}),
			)
			.output(WorkItemRelationSchema),

		...workItemAttemptsProcedures,
		...workItemAttemptLeaseProcedures,
		...workItemAttemptRunProcedures,
		...workItemAttemptRepositoryProcedures,
		...workItemActivityProcedures,
	});

export type WorkItemsContract = typeof workItemsContract;
