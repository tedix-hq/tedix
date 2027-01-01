import {
	RepeatHandoffPlanSchema,
	TaskRepeatSchema,
} from "../utils/task-repeat";
import * as z from "zod";
import { isRecord } from "../utils/is-record";
import { WorkItemIdOrPrefixSchema } from "./work-item-id";
import { TaskFileSchema } from "./task-files";
import { WorkItemCommentPageSchema } from "./work-item-comments";
import { ListWorkItemRelationsResultSchema } from "./work-item-graph";
import {
	WorkItemRelationTypeSchema,
	WorkItemSchema,
	type WorkItem,
} from "./work-item-record";
import { NativeStewardCloseoutInputSchema } from "./steward-closeout";
import { WorkAttemptSchema } from "@tedix/api-contract/schemas/work-attempts";
import { WorkFactoryProjectionCursorSchema } from "@tedix/api-contract/schemas/work-factory-projections";
import { WorkCaseSchema } from "@tedix/api-contract/schemas/work-cases";
import { WorkAttemptCliRowSchema } from "@tedix/api-contract/schemas/work-cli-projections";
import { WorkItemReadinessSchema } from "@tedix/api-contract/schemas/work-readiness";
import { ResolvedWorkEvidenceSchema } from "@tedix/api-contract/schemas/work-evidence";

export const PublicGetWorkItemInputSchema = z.object({
	nativeStewardCloseout: z.never().optional(),
	view: z
		.enum(["item", "comments"])
		.optional()
		.describe(
			"Return the Work Item and task files, optionally with its newest page of comments. Omit for related Work, evidence, project, and permissions.",
		),
	includeRunState: z
		.boolean()
		.optional()
		.describe(
			"Add latestAttempt and readiness, so one call shows how the last run ended and what the Work Item waits for. Has no effect with view.",
		),
	id: WorkItemIdOrPrefixSchema,
	taskFileOffset: z
		.number()
		.int()
		.nonnegative()
		.optional()
		.describe("Pass taskFilesNextOffset to read the next page of task files."),
});
export const GetWorkItemInputSchema = z.union([
	PublicGetWorkItemInputSchema,
	NativeStewardCloseoutInputSchema,
]);
export const ListWorkItemAttemptsInputSchema = z.union([
	z.strictObject({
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
		plainCompletion: z.never().optional(),
	}),
	z.object({
		id: z.uuid(),
		nativeStewardCloseout: z.never().optional(),
		note: z.never().optional(),
		expectedHandInVersion: z.number().int().positive(),
		plainCompletion: z.never().optional(),
	}),
	z.strictObject({
		// Older API versions must reject this request instead of stripping its fence.
		id: z.literal("plain-completion"),
		plainCompletion: z.strictObject({
			workItemId: z.uuid(),
			accountId: z.string().min(1).max(300),
			orgId: z.uuid(),
			expectedVersion: z.number().int().positive(),
		}),
	}),
	NativeStewardCloseoutInputSchema,
]);

export const SendBackWorkHandInInputSchema = z.object({
	id: z.uuid(),
	expectedHandInVersion: z.number().int().positive(),
	reason: z.string().trim().min(1).max(4000),
});

export const HandInHumanTaskInputSchema = z.object({
	id: z.uuid(),
	expectedVersion: z.number().int().positive(),
	note: z.string().trim().max(4000).optional(),
});

type HumanTask = Pick<
	WorkItem,
	| "executorType"
	| "executorId"
	| "accountableOwnerType"
	| "accountableOwnerId"
	| "disposition"
	| "reviewOfWorkItemId"
	| "reviewPolicy"
	| "reviewerType"
	| "reviewerId"
	| "riskLevel"
	| "metadata"
	| "handedInAt"
	| "handedInAttemptId"
>;

export function humanHandInAssignee(item: HumanTask) {
	if (item.executorType !== "human" || !canHandInForHumanReview(item))
		return null;
	return item.executorId && item.executorId !== "human"
		? item.executorId
		: item.accountableOwnerType === "user"
			? item.accountableOwnerId
			: null;
}

export function canHandInForHumanReview(item: HumanTask) {
	if (
		item.disposition !== "accepted" ||
		item.reviewOfWorkItemId ||
		item.metadata?.reviewStep ||
		item.handedInAt
	)
		return false;
	return item.reviewPolicy === "approval"
		? item.reviewerType === "user" && !!item.reviewerId
		: item.reviewPolicy === "none" &&
				item.riskLevel !== "critical" &&
				item.metadata?.destructive !== true;
}

export function awaitsHumanTaskOperator(item: HumanTask) {
	return (
		(item.executorType === "human" || !!chatTaskResultOutputId(item)) &&
		!!item.handedInAt &&
		!item.handedInAttemptId &&
		item.reviewPolicy === "none" &&
		!item.reviewOfWorkItemId &&
		item.riskLevel !== "critical" &&
		item.metadata?.destructive !== true &&
		typeof item.metadata?.humanHandInBy === "string"
	);
}

export function chatTaskResultOutputId(item: {
	metadata?: HumanTask["metadata"];
}) {
	return z.uuid().safeParse(item.metadata?.chatTaskResultOutputId).data;
}

/** The current human step comes from one Work revision, including after send-back. */
export function humanHandInStep(item: Partial<HumanTask>) {
	if (
		item.disposition !== "accepted" ||
		(item.executorType !== "human" && !chatTaskResultOutputId(item)) ||
		typeof item.metadata?.humanHandInBy !== "string" ||
		item.reviewOfWorkItemId ||
		item.metadata.reviewStep ||
		item.handedInAttemptId ||
		(item.reviewPolicy !== "none" && item.reviewPolicy !== "approval")
	)
		return;
	if (!item.handedInAt) {
		const feedback = item.metadata.handInFeedback;
		if (isRecord(feedback) && typeof feedback.reason === "string")
			return { label: "Sent back for changes", changes: feedback.reason };
		return;
	}
	const approval = item.reviewPolicy === "approval";
	const labels = item.metadata.humanHandInReviewerNames;
	const names = Array.isArray(labels)
		? labels.filter(
				(label): label is string => typeof label === "string" && !!label.trim(),
			)
		: [];
	const recipients = item.metadata.humanHandInRecipients;
	// Older hand-ins omitted recipients without names. Use the permission rule
	// rather than suggesting that only the named subset can act.
	const reviewers =
		names.length &&
		(!Array.isArray(recipients) || names.length === recipients.length)
			? [...new Set(names)].join(", ")
			: approval
				? "the assigned approver"
				: "an organization owner, admin, or project member allowed to complete tasks";
	return {
		label: approval ? "Waiting for approval" : "Waiting for review",
		reviewers,
	};
}

/** One task in the series a tedi repeats. */
export const RepeatRunSchema = z.object({
	id: z.uuid(),
	dueDate: z.string().nullable(),
	disposition: WorkItemSchema.shape.disposition,
	handedInAt: z.string().nullable(),
	completedAt: z.string().nullable(),
	startFailure: z
		.string()
		.optional()
		.describe("Why its newest start did not work."),
});
export type RepeatRun = z.infer<typeof RepeatRunSchema>;

export const ListRepeatRunsInputSchema = z.strictObject({
	id: WorkItemIdOrPrefixSchema.describe("Any task of the series."),
	cursor: WorkFactoryProjectionCursorSchema.optional().describe(
		"The nextCursor from the previous page, or repeatRunsNextCursor from the task. Omit it for the newest runs.",
	),
});

export const ListRepeatRunsResultSchema = z.object({
	runs: z
		.array(RepeatRunSchema)
		.describe("Newest first. Each is a Work Item of its own."),
	nextCursor: WorkFactoryProjectionCursorSchema.nullable().describe(
		"Pass it as cursor for older runs. Null means these are the oldest.",
	),
});
export type RepeatRunPage = z.infer<typeof ListRepeatRunsResultSchema>;

export const RepeatWorkItemInputSchema = z.object({
	id: z.uuid().describe("A finished task that a tedi did."),
	repeats: TaskRepeatSchema,
	dueDate: z.iso
		.date()
		.describe("The day of the next run, in the rule's time zone."),
});

export const HandOffRepeatInputSchema = RepeatHandoffPlanSchema.extend({
	id: z.uuid(),
	expectedWorkItemVersion: z.number().int().positive(),
	requestId: z.uuid(),
	confirmedTargets: z.literal(true),
});

export const GetWorkItemResultSchema = WorkItemCommentPageSchema.extend({
	workItem: WorkItemSchema,
	taskFiles: z
		.array(TaskFileSchema)
		.optional()
		.describe(
			"Photos and files on this task. Open by ID with get_work_item_file.",
		),
	taskFilesNextOffset: z.number().int().nonnegative().nullable().optional(),
	tediStart: z
		.object({
			conversationId: z.string().optional(),
			failure: z.string().optional(),
		})
		.optional()
		.describe("The chat or start failure for a task accepted with Tedi."),
	canHandIn: z.boolean().optional(),
	canEditDetails: z
		.boolean()
		.optional()
		.describe(
			"Whether the signed-in person may edit this open task's title, description and priority.",
		),
	canMoveDates: z
		.boolean()
		.optional()
		.describe(
			"Whether the signed-in person may move the due and start date: an owner or admin, or the person who does the task.",
		),
	canSetRepeat: z
		.boolean()
		.optional()
		.describe(
			"Whether the signed-in person may make this task repeat or stop that: an owner or admin, or the person who made it for themselves.",
		),
	canRepeat: z
		.boolean()
		.optional()
		.describe(
			"Whether the signed-in person may have the tedi do this finished task again on set days.",
		),
	repeatRuns: z
		.array(RepeatRunSchema)
		.optional()
		.describe(
			"The newest runs of a task a tedi repeats, newest first, down to the task it began with. Each is a Work Item of its own.",
		),
	repeatRunsNextCursor: WorkFactoryProjectionCursorSchema.nullable()
		.optional()
		.describe(
			"Pass this to list_repeat_runs for older runs. Null means repeatRuns holds them all.",
		),
	canWithdraw: z
		.boolean()
		.optional()
		.describe(
			"Whether the signed-in member may take back this untouched proposal of their own.",
		),
	handedInByMe: z.boolean().optional(),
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
	latestAttempt: WorkAttemptCliRowSchema.nullable()
		.optional()
		.describe("The newest run. Only with includeRunState."),
	readiness: WorkItemReadinessSchema.nullable()
		.optional()
		.describe(
			"Whether the Work Item can start and why not. Only with includeRunState; null when it could not be read.",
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
