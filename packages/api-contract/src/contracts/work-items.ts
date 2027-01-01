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
import {
	RequestWorkPlatformApprovalSchema,
	WorkPlatformApprovalResultSchema,
} from "../schemas/work-platform-approval";
import {
	RequestWorkGmailDraftSchema,
	WorkGmailDraftResultSchema,
} from "../schemas/work-gmail-draft";
import {
	AuthorizeOwnedChannelInputSchema,
	RevokeOwnedChannelInputSchema,
} from "../schemas/work-item-marketing";
import {
	CompleteWorkItemInputSchema,
	GetWorkItemInputSchema,
	GetWorkItemResultSchema,
	HandOffRepeatInputSchema,
	HandInHumanTaskInputSchema,
	ListRepeatRunsInputSchema,
	ListRepeatRunsResultSchema,
	RemoveWorkRelationInputSchema,
	RepeatWorkItemInputSchema,
	SendBackWorkHandInInputSchema,
	SetWorkItemParentInputSchema,
} from "../schemas/work-item-detail";
import {
	CreateWorkItemInputSchema,
	RestoreWorkFilingInputSchema,
} from "../schemas/work-item-input";
import {
	ListWorkItemCommentsInputSchema,
	ListWorkItemCommentsResultSchema,
	WorkItemCommentIdSchema,
	WorkItemCommentMentionSchema,
	WorkItemCommentSchema,
} from "../schemas/work-item-comments";
import {
	WorkItemRelationTypeSchema,
	WorkItemSchema,
} from "../schemas/work-item-record";
import {
	ListWorkItemsInputSchema,
	SearchWorkItemContentInputSchema,
	SearchWorkItemContentResultSchema,
} from "../schemas/work-item-list-input";
import { ListWorkItemsResultSchema } from "../schemas/work-item-list-result";
import { WorkItemRelationSchema } from "../schemas/work-item-graph";
import { TASK_FILE_LIMIT } from "../schemas/task-files";
import {
	DelegationAutonomyFeedbackInputSchema,
	DelegationAutonomyFeedbackResultSchema,
	WorkEventSchema,
} from "@tedix/api-contract/schemas/work-activity";
import {
	ListWorkReadinessProjectionInputSchema,
	ListWorkReadinessProjectionResultSchema,
} from "../schemas/work-factory-projections";
import { CARD_SECRET_MESSAGE, containsCardSecret } from "../utils/card-secrets";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { workItemCliProcedures } from "@tedix/api-contract/contracts/work-items-cli";
import { workItemCasesProcedures } from "@tedix/api-contract/contracts/work-items-cases";
import { workItemImportProcedures } from "@tedix/api-contract/contracts/work-items-import";
import { workItemFileProcedures } from "@tedix/api-contract/contracts/work-items-files";
import { workItemGraphProcedures } from "@tedix/api-contract/contracts/work-items-graph";
import { workItemAdmissionProcedures } from "@tedix/api-contract/contracts/work-items-admission";
import { workItemTriageProcedures } from "@tedix/api-contract/contracts/work-items-triage";
import { workItemAttemptsProcedures } from "@tedix/api-contract/contracts/work-items-attempts";
import { workItemActivityProcedures } from "./work-items-activity";
import { workItemAttemptLeaseProcedures } from "./work-items-attempt-leases";
import { workItemAttemptRepositoryProcedures } from "./work-items-attempt-repository";
import { workItemAttemptRunProcedures } from "./work-items-attempt-runs";
import { workItemReportingProcedures } from "./work-items-reporting";

import {
	SetCompletedWorkArchiveInputSchema,
	SetCompletedWorkArchiveResultSchema,
} from "../schemas/work-item-archive";

const JsonRecordSchema = z.record(z.string(), z.unknown());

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
				description:
					"Create or add a Work Item: a new task or to-do for a person or an agent on your team.",
				successStatus: 201,
			})
			.input(CreateWorkItemInputSchema)
			.output(WorkItemSchema),

		list: oc
			.route({
				method: "GET",
				path: "" as `/${string}`,
				summary: "List Work Items",
				description:
					"List Work Items: your organization's tasks and to-dos. Show open tasks with openOnly, or find a task by its title with titleContains.",
			})
			.input(ListWorkItemsInputSchema.optional())
			.output(ListWorkItemsResultSchema),

		setCompletedArchive: oc
			.route({
				method: "POST",
				path: "/completed/archive",
				summary: "Archive or restore selected completed tasks",
				description:
					"Sets the archive state of the reviewed tasks together. Task links, completion and history are retained. Read current versions and archive dates before proposing the change.",
				mcp: {
					tool: "set_completed_work_archive",
					scope: "mcp:work.admin",
					kind: "write",
				},
			})
			.input(SetCompletedWorkArchiveInputSchema)
			.output(SetCompletedWorkArchiveResultSchema),

		searchContent: oc
			.route({
				method: "GET",
				path: "/search/content",
				summary: "Search task descriptions and comments",
				description:
					"Find a phrase in accessible task descriptions and comments. Return excerpts and the exact matching comment IDs.",
				mcp: { tool: "search_work_item_content", scope: "mcp:work.read" },
			})
			.input(SearchWorkItemContentInputSchema)
			.output(SearchWorkItemContentResultSchema),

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
			.input(ListWorkReadinessProjectionInputSchema.optional())
			.output(ListWorkReadinessProjectionResultSchema),

		...workItemCasesProcedures,

		...workItemImportProcedures,

		getById: oc
			.route({
				method: "GET",
				path: "/{id}",
				summary: "Get Work Item",
				description:
					"Read one Work Item (task) by its ID, with its latest run.",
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
		...workItemFileProcedures,

		...workItemReportingProcedures,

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
			.input(RestoreWorkFilingInputSchema)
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
				description: "Mark a Work Item (task) as done.",
			})
			.input(CompleteWorkItemInputSchema)
			.output(WorkItemSchema),

		repeat: oc
			.route({
				method: "POST",
				path: "/{id}/repeat",
				summary: "Have a tedi do a finished task again on set days",
				description:
					"Make a finished task that a tedi did repeat. The same tedi does it on each due day with its own permissions, and every run is a task with a result. Only one is open at a time. Needs a signed-in person who may accept the task: the runs start for them. Returns the next run's task. Pause, resume, skip or stop it with update_work_item_specification on that task: planning.repeatsPaused, dueDate or planning.repeats.",
				mcp: {
					tool: "repeat_work_item",
					kind: "write",
					scope: "mcp:work.write",
				},
			})
			.input(RepeatWorkItemInputSchema)
			.output(WorkItemSchema),

		handOffRepeat: oc
			.route({
				method: "POST",
				path: "/{id}/repeat-handoff",
				summary: "Confirm a new period for a person's repeating task",
				mcp: { hidden: true },
			})
			.input(HandOffRepeatInputSchema)
			.output(WorkItemSchema),

		listRepeatRuns: oc
			.route({
				method: "GET",
				path: "/{id}/repeat-runs",
				summary: "Read a page of the runs of a task a tedi repeats",
				description:
					"List every run of a task that a tedi repeats, newest first, down to the task it began with. Each run is a task with its own result. Pass nextCursor as cursor for older runs.",
				mcp: {
					tool: "list_repeat_runs",
					kind: "read",
					scope: "mcp:work.read",
				},
			})
			.input(ListRepeatRunsInputSchema)
			.output(ListRepeatRunsResultSchema),

		handInHumanTask: oc
			.route({
				method: "POST",
				path: "/{id}/hand-in",
				summary: "Hand in your assigned human task for completion",
				mcp: {
					tool: "hand_in_human_task",
					kind: "write",
					endpointScope: true,
					scope: "mcp:work.write",
				},
			})
			.input(HandInHumanTaskInputSchema)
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

		requestGmailDraft: oc
			.route({
				method: "POST",
				path: "/{id}/gmail-draft-approval",
				summary: "Request approval to save one unsent Gmail test draft",
				description:
					"Only the tedi holding the configured Work Attempt may request this approval. Uses the exact connected test mailbox as the sole recipient. Does not create or send email.",
				mcp: {
					tool: "request_work_gmail_draft",
					kind: "write",
					endpointScope: true,
					scope: "mcp:work.write",
				},
			})
			.input(RequestWorkGmailDraftSchema)
			.output(WorkGmailDraftResultSchema),

		addComment: oc
			.route({
				method: "POST",
				path: "/{id}/comments",
				summary: "Add Work Item comment",
				description: "Add a comment or note to a Work Item (task).",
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
								"Picker selections, ordered by start. Offsets are UTF-16 indices into body, with end exclusive. Use userId for a person or tediId for a tedi. Only text outside these ranges is matched by name.",
							),
						fileIds: z
							.array(z.uuid())
							.max(TASK_FILE_LIMIT)
							.optional()
							.describe(
								"Files already added to this task with confirmTaskFileUpload, shown with this comment.",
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
						requestOwnerUpdate: z
							.boolean()
							.optional()
							.describe(
								"Send this comment from the Work owner to the running agent and ask it to acknowledge. Leave unset for progress reports and discussion.",
							),
						metadata: JsonRecordSchema.optional().describe(
							'Set decisionImpact to "progress" only for routine notes that change no decision facts. Such notes do not stale cards created by the same agent; unmarked and fact-changing comments still do. A note an agent posts through a person\'s command-line login counts as routine: set "facts" when it changes what an open question asks.',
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
				mcp: { scope: "mcp:work.write", fixedScope: "mcp:work.write" },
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
