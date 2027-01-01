import * as z from "zod";
import { PaginationSchema } from "./common";
import { SearchCreationSchema } from "./search-creation";
import { WorkExecutorReferenceSchema } from "./work-attempts";
import { WorkExecutorSchema } from "./work-execution";
import {
	WorkItemDispositionSchema,
	WorkItemKindSchema,
} from "./work-item-fields";
import {
	WorkItemClassSchema,
	WorkItemPrioritySchema,
} from "./work-item-record";
import {
	WorkListReadinessFilterSchema,
	WorkWaitKindSchema,
} from "./work-readiness";

const SearchWorkCompletionSchema = z
	.strictObject({
		completedFrom: z.iso
			.datetime()
			.optional()
			.describe("Inclusive finish time"),
		completedBefore: z.iso
			.datetime()
			.optional()
			.describe("Exclusive finish time"),
	})
	.refine(
		({ completedFrom, completedBefore }) =>
			completedFrom && completedBefore
				? completedFrom < completedBefore
				: Boolean(completedFrom || completedBefore),
		"Provide at least one finish date; the start must precede the end.",
	);

export type SearchWorkCompletion = z.infer<typeof SearchWorkCompletionSchema>;

export const SearchWorkItemContentInputSchema = z
	.object({
		query: z.string().trim().max(200),
		creation: SearchCreationSchema.optional().describe(
			"Search tasks by their original creator and creation time. Includes titles and descriptions; omits comments.",
		),
		completion: SearchWorkCompletionSchema.optional().describe(
			"Only completed tasks whose recorded finish time falls in this range, regardless of when they were created. Can be combined with creation filters.",
		),
		limit: z
			.int()
			.min(1)
			.max(25)
			.default(12)
			.describe("Maximum hits per source (descriptions and comments)."),
	})
	.strict();
export const SearchWorkItemContentResultSchema = z.array(
	z.object({
		workItemId: z.string(),
		title: z.string(),
		snippet: z.string(),
		commentId: z.string().nullable(),
		at: z
			.string()
			.describe(
				"When the matched comment was written, or when the matched task was created.",
			),
		disposition: WorkItemDispositionSchema.describe(
			"The task's lifecycle state, so completed and cancelled tasks are told apart.",
		),
		completedAt: z.string().nullable(),
		replacedBy: z
			.object({ workItemId: z.string(), title: z.string(), at: z.string() })
			.nullable()
			.describe(
				"A task that was explicitly recorded as replacing this one, and when. Null when nothing records a replacement; it does not say the match is current.",
			),
	}),
);

export const WorkDueDaysSchema = z
	.strictObject({ from: z.iso.date(), through: z.iso.date() })
	.refine(({ from, through }) => from <= through, {
		message: "The last due day cannot be before the first.",
		path: ["through"],
	});

export const ListWorkItemsInputSchema = z
	.object({
		disposition: WorkItemDispositionSchema.optional().describe(
			'Server-side lifecycle filter: proposed | accepted | completed | cancelled. There is no "status" field — "pending" work is disposition proposed (not yet accepted) or accepted (admitted, not completed).',
		),
		excludeDisposition: WorkItemDispositionSchema.optional().describe(
			"Server-side lifecycle filter: leave out Work Items with this disposition. excludeDisposition proposed lists accepted, completed and cancelled Work without the proposals still in triage.",
		),
		archived: z
			.boolean()
			.optional()
			.describe(
				"True lists archived completed tasks. False excludes archived completed tasks. Omit to include both.",
			),
		openOnly: z
			.boolean()
			.optional()
			.describe("Keep proposed and accepted Work."),
		withoutWorkGroup: z
			.boolean()
			.optional()
			.describe(
				"Keep only Work that has no epic membership. Closed epics still count as memberships.",
			),
		goalId: z
			.uuid()
			.optional()
			.describe("Keep Work serving this goal directly or through its project."),
		executor: z
			.union([WorkExecutorSchema, z.array(WorkExecutorSchema).min(1).max(32)])
			.optional(),
		executorType: WorkExecutorReferenceSchema.shape.type
			.optional()
			.describe(
				"Match this executor type. When provided, executor names match exact IDs within the type.",
			),
		dispatchReadyOnly: z.boolean().optional(),
		readiness: WorkListReadinessFilterSchema.optional(),
		waitingFor: WorkWaitKindSchema.optional().describe(
			"Keep accepted Work with this primary reason for waiting. Evaluates at most 500 accepted Work Items.",
		),
		includeWaitingFor: z
			.boolean()
			.optional()
			.describe("Include the primary wait category on not-ready rows."),
		groupReadyByProject: z
			.literal(true)
			.optional()
			.describe(
				"On the first page, include readiness counts and break down the ready count by project.",
			),
		includeReadiness: z
			.boolean()
			.optional()
			.describe(
				"Add each accepted row's readiness (the `work readiness` result and its one-line reason) and, on the first page, readinessCounts (ready, notReady and notReadyByReason) over the accepted Work these filters select. With projectId and disposition accepted this answers a project's readiness by reason in one call.",
			),
		includeCapabilityBlockers: z
			.boolean()
			.optional()
			.describe(
				"On the first page, include the capability blocker groups for accepted coding Work in readinessCounts.",
			),
		includeDelivery: z.boolean().optional(),
		includeCost: z
			.boolean()
			.optional()
			.describe(
				"Add runCost to each row: what its finished runs cost together.",
			),
		includeCommitProof: z.boolean().optional(),
		sortBy: z.literal("completion").optional(),
		includeRelationships: z
			.boolean()
			.optional()
			.describe(
				"Include epic memberships and active dependency blockers on each row.",
			),
		openOrFinishedSince: z.iso
			.datetime()
			.optional()
			.describe(
				"Include open Work and Work completed or landed since this instant, with the first Attempt start for each row.",
			),
		workKind: WorkItemKindSchema.optional(),
		objectiveId: z.uuid().optional(),
		workClass: WorkItemClassSchema.optional(),
		projectId: z.uuid().optional(),
		workspaceId: z
			.uuid()
			.optional()
			.describe("List tasks added directly to this workspace."),
		sourceDocumentId: z
			.uuid()
			.optional()
			.describe(
				"List tasks created from this document. Requires read access to the document.",
			),
		epicId: z.uuid().optional(),
		accountableOwnerId: z
			.string()
			.trim()
			.min(1)
			.max(300)
			.optional()
			.describe(
				"Server-side filter on the exact accountable owner identity (e.g. a tedi id), applied before paging so one owner's items are never hidden behind another owner's.",
			),
		parentWorkItemId: z
			.uuid()
			.optional()
			.describe(
				"Server-side filter: keep only the direct sub-tasks of this Work Item.",
			),
		objectiveLinked: z
			.boolean()
			.optional()
			.describe(
				"Server-side filter: true keeps only items linked to an objective, false only unlinked items.",
			),
		// Server-side id resolver: match ids starting with this lowercase
		// uuid fragment. Composes with every other filter.
		idPrefix: z
			.string()
			.regex(
				/^[0-9a-f-]{6,36}$/,
				"idPrefix must be 6-36 characters using only [0-9a-f-]",
			)
			.optional(),
		// Every word occurs in the title, in any order (LIKE wildcards are literal).
		titleContains: z.string().min(1).max(200).optional(),
		priority: WorkItemPrioritySchema.optional().describe(
			"Server-side filter: keep Work Items with exactly this priority.",
		),
		customerVisibleOnly: z
			.boolean()
			.optional()
			.describe(
				"Server-side PRE-FILTER that drops the dominant internal execution shapes (agent-session rows and transitional purpose contexts) before paging, so an embedded customer board is not paging through factory records to reach its own work. It is NOT the customer-visibility authority: the full rule has seven clauses and lives with the renderer, which must still apply it to what comes back.",
			),
		mattersThrough: z.iso
			.datetime()
			.optional()
			.describe(
				"Server-side Work-home filter: keep critical or high-priority Work, or Work whose own due date or deadline falls on or before this instant.",
			),
		overdueBefore: z
			.object({ day: z.iso.date(), instant: z.iso.datetime() })
			.optional()
			.describe(
				"Open Work due before today. Pass the local calendar day and the UTC instant at its start. A deadline is used when no due date is set.",
			),
		dueDays: WorkDueDaysSchema.optional().describe(
			"Keep tasks whose recorded due date falls between these calendar days, inclusive. Undated tasks are excluded.",
		),
		needsProject: z
			.literal(true)
			.optional()
			.describe(
				"Server-side filter: keep work marked as unfiled that still has no project. Moving it into a project removes it from this list.",
			),
		awaitingApprovalBy: z
			.string()
			.trim()
			.min(1)
			.max(300)
			.optional()
			.describe(
				"Server-side filter: keep accepted Work handed in for this person's approval (review policy approval, reviewer is this user id). Pass me for the calling person.",
			),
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
	})
	.extend(PaginationSchema.shape)
	// Strict: a silently stripped unknown key (e.g. `status`) would
	// no-op the caller's filter. Unknown keys error and name themselves.
	.strict();
