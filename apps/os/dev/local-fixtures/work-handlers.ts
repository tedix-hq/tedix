/**
 * Local fixture handlers: Work item, interaction and attention procedures.
 */

import { localTaskFile, localTaskFileSources } from "./files";
import * as z from "zod";
import type { SearchWorkItemContentInputSchema } from "@tedix/api-contract/schemas/work-item-list-input";
import {
	hasWords,
	searchPhraseMatcher,
} from "@tedix/api-contract/utils/search-words";
import { SetCompletedWorkArchiveInputSchema } from "@tedix/api-contract/schemas/work-item-archive";
import type { WorkCaseDetailSchema } from "@tedix/api-contract/schemas/work-cases";
import type { CreateWorkItemInput } from "@tedix/api-contract/schemas/work-item-input";
import type { WorkItemComment } from "@tedix/api-contract/schemas/work-item-comments";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import type { Objective } from "@tedix/api-contract/contracts/tedi-objectives";
import {
	attentionFixture,
	getAttentionFixtureLayout,
	updateAttentionFixtureLayout,
	visitAttentionFixture,
} from "../attention-fixtures";
import { workMapFixture } from "../work-map-fixture";
import { officeActivityFixture } from "../office-activity-fixture";
import type { AttentionLayout } from "@tedix/api-contract/schemas/attention-layout";
import { sampleLearningModel } from "../demo-pack";
import { decisionGraphFixture } from "../decision-graph-fixture";
import { fid, ORG_ID, RpcError, T0, T5, TEDI_MILES, TEDI_NOVA } from "./core";
import { findOutput, paginate, type Pagination } from "./lookups";
import {
	LOCAL_KNOCKS,
	LOCAL_LESSONS,
	localAgentSessions,
	localKnockDetail,
	localKnockRow,
	respondToLocalKnock,
	localProjectContributors,
	localSnoozes,
	localStewardRoutes,
} from "./office";
import { LOCAL_CASE_ITEMS, localCases } from "./policies";
import {
	localSearchTaskComments as seedComments,
	localSearchTaskCreator,
	localSearchTaskReplacement,
	localSearchWorkItems,
} from "./search-sample";
import {
	MAP_WORK_ITEMS,
	PROJECTS,
	resetWorkItems,
	WORK_ATTEMPTS,
	WORK_ITEMS,
	workItem,
	workItemId,
	workItemSummary,
} from "./work";
import { TEDIS } from "./tedis";
import {
	changeLocalRepeat,
	localRepeatRuns,
	repeatingWorkItem,
	repeatLocalTask,
} from "./repeating-work";
import { machineHandlers } from "./work-machine-handlers";
import { attemptHandlers } from "./work-attempt-handlers";
import { projectHandlers } from "./work-project-handlers";
import { ORG_MEMBERSHIP } from "./apps";
import sampleMembers from "../demo-pack/members.json";

const LOCAL_GOALS: Objective[] = [
	{
		id: fid("d5", 1),
		tediId: null,
		accountableOwnerType: "user" as const,
		accountableOwnerId: "dev-operator",
		orgId: ORG_ID,
		purposeCharterId: null,
		title: "Customers trust every recommendation",
		description: null,
		approach: null,
		successCriteria:
			"Every recommendation is timely, evidence-backed, and easy to act on.",
		constraints: null,
		type: "standing" as const,
		status: "active" as const,
		riskLevel: "medium" as const,
		priority: 1,
		gateConfig: null,
		budgetConfig: null,
		progress: null,
		createdAt: T0,
		updatedAt: null,
		completedAt: null,
	},
];
const localGoalEdits = new Map<string, Objective>();

/** Wake times of proposals snoozed in this local session. */
const LOCAL_SNOOZES = new Map<string, string>();
/** Proposals declined or closed as duplicates in this local session. */
const LOCAL_TRIAGE_EXITS = new Set<string>();
/** Who does a task, as chosen in this local session, by Work Item id. */
const LOCAL_EXECUTORS = new Map<string, { type: string; id: string }>();
/** Tasks given a project in this local session, by Work Item id. */
const LOCAL_PROJECT_MOVES = new Map<string, string>();
const LOCAL_TASK_ARCHIVES = new Map<string, string>();
const LOCAL_TASK_SENDS = new Map<string, WorkItem>();
const LOCAL_TASK_DOCUMENTS = new Map<string, string>();
const localTaskSaves = new Map<string, { version: number; name: string }>();
const taskComments = new Map<string, Map<string, WorkItemComment>>();
const localDueDate = z.union([z.iso.date(), z.iso.datetime()]);

const workspaceTaskIntentPrefix = (workspaceId: string) =>
	`workspace:${workspaceId}:task:`;

export function resetLocalWorkItems(): void {
	resetWorkItems();
	localGoalEdits.clear();
	LOCAL_TASK_SENDS.clear();
	LOCAL_TASK_DOCUMENTS.clear();
	LOCAL_TASK_ARCHIVES.clear();
	localTaskSaves.clear();
	taskComments.clear();
}

function localSearchTaskComments(id: string) {
	return [...(taskComments.get(id)?.values() ?? [])]
		.reverse()
		.concat(seedComments(id));
}

function localTaskFacts(
	row: { id: string; disposition: string; completedAt: string | null },
	at: string,
) {
	return {
		at,
		disposition: row.disposition,
		completedAt: row.completedAt,
		replacedBy: localSearchTaskReplacement(row.id),
	};
}

function commentTaskId(id: string) {
	const item = localSearchWorkItems().find((row) => row.id.startsWith(id));
	if (item) return item.id;
	if (repeatingWorkItem(id) || MAP_WORK_ITEMS.some((row) => row.id === id))
		return id;
	throw new RpcError("NOT_FOUND", "Work item not found");
}

export function addLocalTaskComment(
	input: {
		id: string;
		body: string;
		idempotencyKey?: string;
		metadata?: WorkItemComment["metadata"];
		fileIds?: string[];
	},
	viewerId: string,
): WorkItemComment {
	const workItemId = commentTaskId(input.id);
	if (!input.body?.trim() || input.body.length > 10000)
		throw new RpcError(
			"BAD_REQUEST",
			"Enter a comment of 1 to 10000 characters",
		);
	const comments =
		taskComments.get(workItemId) ?? new Map<string, WorkItemComment>();
	const key = input.idempotencyKey ?? crypto.randomUUID();
	const existing = comments.get(key);
	if (existing) return existing;
	const comment: WorkItemComment = {
		id: crypto.randomUUID(),
		workItemId,
		orgId: ORG_ID,
		authorType: "user",
		authorId: viewerId,
		body: input.body,
		metadata: input.fileIds?.length
			? {
					...input.metadata,
					taskFiles: input.fileIds.map((fileId) =>
						localTaskFile({ workItemId, fileId }),
					),
				}
			: (input.metadata ?? null),
		createdAt: new Date().toISOString(),
	};
	comments.set(key, comment);
	taskComments.set(workItemId, comments);
	return comment;
}

export function createLocalTask(
	task: CreateWorkItemInput,
	viewerId: string,
): WorkItem {
	const title = typeof task?.title === "string" ? task.title.trim() : "";
	if (!title || title.length > 500) {
		throw new RpcError(
			"BAD_REQUEST",
			"Enter a task title of 1 to 500 characters",
		);
	}
	const source = task.sourceDocumentId
		? findOutput(task.sourceDocumentId)
		: undefined;
	if (source && source.kind !== "document")
		throw new RpcError("BAD_REQUEST", "The source must be a document");
	const key = task.sourceDocumentTaskKey
		? JSON.stringify([task.workspaceId, source?.id, task.sourceDocumentTaskKey])
		: task.idempotencyKey
			? JSON.stringify([viewerId, task.idempotencyKey])
			: undefined;
	const saved = key && LOCAL_TASK_SENDS.get(key);
	if (saved) return saved;
	if (
		task.dueDate !== undefined &&
		!localDueDate.safeParse(task.dueDate).success
	)
		throw new RpcError("BAD_REQUEST", "Enter a valid due date");

	const id = crypto.randomUUID();
	const item: WorkItem = {
		...workItem(
			0,
			title,
			"candidate",
			null,
			task.priority ?? "normal",
			new Date().toISOString(),
		),
		id,
		admissionSpecRevision: id,
		description: task.description ?? null,
		workKind: task.workKind ?? "other",
		riskLevel: task.riskLevel ?? "medium",
		reviewPolicy: task.reviewPolicy ?? "none",
		reviewerType: null,
		reviewerId: null,
		accountableOwnerType: task.accountableOwnerType ?? "user",
		accountableOwnerId: task.accountableOwnerId ?? viewerId,
		executorType: task.executorReference?.type ?? null,
		executorId: task.executorReference?.id ?? null,
		projectId: task.projectId ?? null,
		workspaceId: task.workspaceId ?? null,
		objectiveId: task.objectiveId ?? null,
		workClass: task.workClass ?? "maintenance",
		dueDate: task.dueDate ?? null,
		sourceIntentId: task.workspaceId
			? `${workspaceTaskIntentPrefix(task.workspaceId)}${id}`
			: (task.sourceIntentId ?? null),
		metadata: task.repeats
			? { repeats: task.repeats, repeatsSetBy: viewerId }
			: task.sourceDocumentTaskKey
				? { sourceDocumentTaskKey: task.sourceDocumentTaskKey }
				: null,
	};
	WORK_ITEMS.unshift(item);
	if (key) LOCAL_TASK_SENDS.set(key, item);
	if (source) LOCAL_TASK_DOCUMENTS.set(id, source.id);
	return item;
}

function localProposal(id: string) {
	const item = WORK_ITEMS.find((row) => row.id === id);
	if (!item) throw new RpcError("NOT_FOUND", "Work item not found");
	if (item.disposition !== "proposed" || LOCAL_TRIAGE_EXITS.has(id))
		throw new RpcError(
			"CONFLICT",
			"Only proposed work can leave triage this way",
		);
	return item;
}

/** The sample board stays as seeded; only the triage lists drop the item. */
function cancelLocalProposal(id: string) {
	const item = localProposal(id);
	LOCAL_TRIAGE_EXITS.add(id);
	return {
		...item,
		disposition: "cancelled" as const,
		cancelledAt: new Date().toISOString(),
	};
}

function matchesWorkGroup(
	id: string,
	input?: { epicId?: string; withoutWorkGroup?: boolean },
) {
	const groups = LOCAL_CASE_ITEMS.filter((item) => item.workItemId === id);
	return (
		(!input?.epicId || groups.some((item) => item.caseId === input.epicId)) &&
		(!input?.withoutWorkGroup || groups.length === 0)
	);
}

export const workHandlers: Record<string, (input: never) => unknown> = {
	"decisionGraph/getContext": (input: { cardId: string }) =>
		decisionGraphFixture(input.cardId),
	"decisionGraph/listAgentDecisions": () => ({
		decisions: [],
		classes: [],
		summary: "No recent agent decisions.",
	}),
	"workMap/read": (
		input:
			| {
					epicId?: string;
					withoutWorkGroup?: boolean;
					titleContains?: string;
					projectId?: string;
			  }
			| undefined,
	) => {
		const map = workMapFixture();
		if (
			!input?.epicId &&
			!input?.withoutWorkGroup &&
			!input?.titleContains &&
			!input?.projectId
		)
			return map;
		const items = WORK_ITEMS.filter(
			(row) =>
				(row.disposition === "accepted" || row.disposition === "proposed") &&
				matchesWorkGroup(row.id, input) &&
				(!input.titleContains ||
					row.title
						.toLowerCase()
						.includes(input.titleContains.toLowerCase())) &&
				(!input.projectId || input.projectId === row.projectId),
		).map((row) => ({
			id: row.id,
			title: row.title,
			disposition: row.disposition,
			priority: row.priority,
			parentId: row.parentWorkItemId,
			projectId: row.projectId,
			objectiveId: row.objectiveId,
			executor: row.executorId,
			attemptState: null,
			lastEventAt: row.createdAt,
			signals: [],
		}));
		return { ...map, items, notMoving: [] };
	},
	"workInteractions/listDecidedForYou": () => ({ data: [], nextBefore: null }),
	"attention/listDeckCards": () => ({
		cards: [],
		count: 0,
		complete: true,
		observedAt: new Date().toISOString(),
	}),
	"tediObjectives/list": (input: Pagination | undefined) =>
		paginate(
			LOCAL_GOALS.map((goal) => localGoalEdits.get(goal.id) ?? goal),
			input,
		),
	"tediObjectives/update": ({
		id,
		...fields
	}: { id: string } & Partial<
		Pick<
			Objective,
			| "accountableOwnerType"
			| "accountableOwnerId"
			| "title"
			| "successCriteria"
			| "status"
		>
	>) => {
		const goal =
			localGoalEdits.get(id) ?? LOCAL_GOALS.find((row) => row.id === id);
		if (!goal) throw new RpcError("NOT_FOUND", "Objective not found");
		const saved = { ...goal, ...fields, updatedAt: new Date().toISOString() };
		localGoalEdits.set(id, saved);
		return saved;
	},
	"workItems/listCases": (input: {
		stages?: string[];
		projectId?: string;
	}) => ({
		data: localCases()
			.filter(
				(row) =>
					(!input?.stages || input.stages.includes(row.stage)) &&
					(!input?.projectId || input.projectId === row.projectId),
			)
			.map((row) => {
				const dispositions = LOCAL_CASE_ITEMS.filter(
					(item) => item.caseId === row.id,
				).map(
					(item) =>
						WORK_ITEMS.find((workItem) => workItem.id === item.workItemId)
							?.disposition,
				);
				const openItemCount = dispositions.filter(
					(disposition) =>
						disposition === "proposed" || disposition === "accepted",
				).length;
				const finishedItemCount = dispositions.filter(
					(disposition) => disposition === "completed",
				).length;
				return {
					...row,
					openItemCount,
					finishedItemCount,
					cancelledItemCount: dispositions.filter(
						(disposition) => disposition === "cancelled",
					).length,
					totalItemCount: openItemCount + finishedItemCount,
				};
			}),
		nextCursor: null,
	}),
	"workItems/getCase": (input: {
		caseId: string;
		includeTimeline?: boolean;
	}): z.output<typeof WorkCaseDetailSchema> => {
		const workCase = localCases().find((row) => row.id === input.caseId);
		if (!workCase) throw new RpcError("NOT_FOUND", "Case not found");
		const links = LOCAL_CASE_ITEMS.filter((row) => row.caseId === input.caseId);
		const runs = WORK_ATTEMPTS.filter((attempt) =>
			links.some((link) => link.workItemId === attempt.workItemId),
		).length;
		return {
			workCase,
			runCost: { totalUsd: null, runs, unreported: runs },
			notes: [],
			...(input.includeTimeline && {
				timeline: WORK_ITEMS.filter((item) =>
					links.some((link) => link.workItemId === item.id),
				).map(({ id, title, disposition, completedAt, cancelledAt }) => ({
					id,
					title,
					disposition,
					startedAt:
						WORK_ATTEMPTS.filter((attempt) => attempt.workItemId === id)
							.map((attempt) => attempt.startedAt)
							.sort()[0] ?? null,
					endedAt: completedAt ?? cancelledAt,
				})),
			}),
			items: {
				data: links,
				nextCursor: null,
			},
		};
	},
	"workItems/attachCaseWorkItem": (input: {
		caseId: string;
		workItemId: string;
		rationale?: string;
	}) => {
		const row = {
			id: fid("b3", LOCAL_CASE_ITEMS.length + 1),
			orgId: ORG_ID,
			caseId: input.caseId,
			workItemId: input.workItemId,
			rationale: input.rationale ?? null,
			discoveredAt: new Date().toISOString(),
		};
		LOCAL_CASE_ITEMS.push(row);
		return row;
	},
	"workItems/detachCaseWorkItem": (input: {
		caseId: string;
		workItemId: string;
	}) => {
		const index = LOCAL_CASE_ITEMS.findIndex(
			(row) =>
				row.caseId === input.caseId && row.workItemId === input.workItemId,
		);
		if (index < 0) throw new RpcError("NOT_FOUND", "Work Item is not attached");
		const [removed] = LOCAL_CASE_ITEMS.splice(index, 1);
		return removed;
	},

	"workAgentSessions/attention": (input: { workspaceId?: string }) =>
		attentionFixture(input.workspaceId),
	"workAgentSessions/getAttentionLayout": () => getAttentionFixtureLayout(),
	"workAgentSessions/updateAttentionLayout": (input: {
		layout: AttentionLayout;
		expectedRevision: number;
	}) => updateAttentionFixtureLayout(input),
	"workAgentSessions/visitAttention": () => visitAttentionFixture(),
	"workAgentSessions/list": (input: { includeEnded?: boolean } | undefined) =>
		localAgentSessions(input?.includeEnded),
	"workAgentSessions/listRequests": () => ({ data: [] }),
	"workAgentSessions/listOperations": () => officeActivityFixture(),
	"workAgentSessions/contributors": (input: { projectId: string }) =>
		localProjectContributors(input.projectId),
	// Sample data has no automatic follow-up reminders to close.
	"workInteractions/dismissReminders": () => ({ dismissed: [] }),
	"workInteractions/snooze": (input: {
		requestId: string;
		expectedVersion: number;
		until: string;
	}) => {
		const detail = localKnockDetail(input.requestId);
		if (
			!detail ||
			detail.request.version !== input.expectedVersion ||
			detail.request.state !== "open" ||
			Date.parse(input.until) <= Date.now()
		)
			throw new RpcError("CONFLICT", "Card changed or invalid wake time");
		localSnoozes.set(input.requestId, input.until);
		return {
			...detail.request,
			metadata: {
				...detail.request.metadata,
				followThrough: { snoozedUntil: input.until },
			},
		};
	},
	"workInteractions/delegateToSteward": (input: {
		requestId: string;
		expectedRequestVersion: number;
		reason: string;
	}) => {
		const detail = localKnockDetail(input.requestId);
		if (
			!detail ||
			detail.request.version !== input.expectedRequestVersion ||
			detail.request.state !== "open" ||
			localStewardRoutes.has(input.requestId)
		)
			throw new RpcError("CONFLICT", "Question is no longer delegatable");
		localStewardRoutes.add(input.requestId);
		const steward = "00000000-0000-4000-8000-0000000000c7";
		return {
			request: {
				...detail.request,
				version: detail.request.version + 1,
				requestedFromType: "tedi",
				requestedFromId: steward,
				metadata: {
					...detail.request.metadata,
					delegation: {
						toTediId: steward,
						reason: input.reason,
						via: "steward",
					},
				},
			},
			steward: { id: steward, name: "CTO" },
			woken: false,
		};
	},
	"workInteractions/listInbox": (
		input: { states?: string[]; urgency?: string } | undefined,
	) => ({
		data: LOCAL_KNOCKS.filter(
			(knock) =>
				!localStewardRoutes.has(fid("a7", knock.n)) &&
				(knock.state !== "open" ||
					(localSnoozes.get(fid("a7", knock.n)) ?? "") <=
						new Date().toISOString()) &&
				(!input?.states || input.states.includes(knock.state)) &&
				(!input?.urgency || input.urgency === knock.urgency),
		).map(localKnockRow),
		nextCursor: null,
		hasMore: false,
		observedAt: new Date().toISOString(),
	}),
	// Sample decisions are already seeded; refreshing never creates duplicates.
	"workInteractions/refreshDecisionSources": () => ({
		created: 0,
		superseded: 0,
		scanned: WORK_ITEMS.length,
		hasMore: false,
	}),
	"learningFeedback/model": () => sampleLearningModel([], 0),
	"learningFeedback/recordDeckRoutings": () => ({ recorded: 0 }),
	"workApprovals/listInbox": () => ({
		data: [],
		nextCursor: null,
		hasMore: false,
		observedAt: new Date().toISOString(),
	}),
	"workInteractions/respond": respondToLocalKnock,
	"workInteractions/get": (input: { requestId: string }) =>
		localKnockDetail(input.requestId),
	"agentTurnTriage/getReplyDraftAcceptance": () => ({
		byTurnType: [
			{
				turnType: "ship",
				drafts: 3,
				decided: 1,
				accepted: 0,
				edited: 1,
				replaced: 0,
				rate: 0,
				eligible: false,
				autoSent: 2,
				autoFollowedUp: 1,
				overridden: 0,
				overrideRate: 0,
			},
		],
		policy: { minDrafts: 50, minRate: 0.9 },
	}),
	"agentTurnTriage/getCaptureHealth": () => ({
		turns: 14,
		drafts: 6,
		lessons: 9,
	}),
	"agentTurnTriage/getReplyDraftLeaderboard": () => {
		const score = (
			answered: number,
			autoSent: number,
			stood: number,
			corrected: number,
			avgReplySeconds: number | null,
		) => ({
			answered,
			autoSent,
			stood,
			corrected,
			steered: 0,
			avgReplySeconds,
		});
		return {
			tedis: [
				{
					tediId: TEDI_NOVA,
					name: "Nova",
					avatar: null,
					week: score(14, 9, 11, 2, 38),
					today: score(3, 2, 3, 0, 31),
					level: {
						stage: "apprentice" as const,
						nextStage: "operator" as const,
						stood: 12,
						corrected: 1,
						target: 25,
						minStandingRate: 0.9,
						streakDays: 4,
					},
				},
				{
					tediId: TEDI_MILES,
					name: "Miles",
					avatar: null,
					week: score(6, 2, 4, 1, 52),
					today: score(1, 0, 0, 1, 64),
					level: null,
				},
			],
		};
	},
	"agentTurnTriage/listLessons": () => ({
		lessons: LOCAL_LESSONS.map((lesson) => {
			const added = new Date(
				Date.now() - lesson.addedMinutesAgo * 60_000,
			).toISOString();
			return {
				id: fid("b1", lesson.n),
				fromCallerFeedback: true,
				text: lesson.text,
				addedAt: added,
				learnedFrom: lesson.replies
					? { replies: lesson.replies, lastReplyAt: added, fromCaller: true }
					: null,
			};
		}),
	}),

	// --- activity ---
	"workItems/searchContent": (
		input: z.input<typeof SearchWorkItemContentInputSchema>,
	) => {
		const { query, creation, completion, limit = 12 } = input;
		const find = searchPhraseMatcher(query);
		const items = localSearchWorkItems().filter(
			({ disposition, completedAt }) =>
				!completion ||
				(disposition === "completed" &&
					completedAt !== null &&
					(!completion.completedFrom ||
						completedAt >= completion.completedFrom) &&
					(!completion.completedBefore ||
						completedAt < completion.completedBefore)),
		);
		const filtered = creation || completion;
		const descriptions = items.flatMap((row) => {
			// The creator is independent of the assigned tedi.
			const creatorId =
				row.id === workItemId(1)
					? "dev-operator"
					: localSearchTaskCreator(row.id);
			const titleMatch = query && hasWords(row.title, query);
			const descriptionMatch =
				query &&
				row.description &&
				(hasWords(row.description, query) || find(row.description))
					? row.description
					: "";
			if (
				(creation?.maker &&
					(creation.maker.kind !== "user" ||
						creatorId !== creation.maker.id)) ||
				(creation?.createdFrom && row.createdAt < creation.createdFrom) ||
				(creation?.createdBefore && row.createdAt >= creation.createdBefore) ||
				(query &&
					!descriptionMatch &&
					!find(row.title) &&
					!(filtered && (titleMatch || row.id.startsWith(query)))) ||
				(!query && !filtered)
			)
				return [];
			return [
				{
					workItemId: row.id,
					title: row.title,
					commentId: null,
					snippet: descriptionMatch,
					...localTaskFacts(row, row.createdAt),
				},
			];
		});
		const comments =
			!creation && query
				? items.flatMap((row) =>
						localSearchTaskComments(row.id)
							.filter(
								(comment) =>
									hasWords(comment.body, query) || find(comment.body),
							)
							.map((comment) => ({
								workItemId: row.id,
								title: row.title,
								commentId: comment.id,
								snippet: comment.body,
								...localTaskFacts(row, comment.createdAt),
							})),
					)
				: [];
		return [...descriptions.slice(0, limit), ...comments.slice(0, limit)];
	},
	"workItems/setCompletedArchive": (payload: unknown) => {
		const { items, archived } =
			SetCompletedWorkArchiveInputSchema.parse(payload);
		const completed = new Map(
			localSearchWorkItems()
				.filter((row) => row.disposition === "completed")
				.map((row) => [row.id, row]),
		);
		if (
			items.some(
				({ id, version, archivedAt }) =>
					completed.get(id)?.version !== version ||
					(LOCAL_TASK_ARCHIVES.get(id) ?? null) !== archivedAt ||
					Boolean(archivedAt) === archived,
			)
		)
			throw new RpcError(
				"CONFLICT",
				"The selection changed or includes an unavailable task.",
			);
		const at = new Date().toISOString();
		for (const { id } of items) {
			if (archived) LOCAL_TASK_ARCHIVES.set(id, at);
			else LOCAL_TASK_ARCHIVES.delete(id);
		}
		return { changed: items.length };
	},
	"workItems/list": (
		input:
			| {
					disposition?: string;
					excludeDisposition?: string;
					archived?: boolean;
					openOnly?: boolean;
					withoutWorkGroup?: boolean;
					epicId?: string;
					goalId?: string;
					workKind?: string;
					projectId?: string;
					workspaceId?: string;
					sourceDocumentId?: string;
					idPrefix?: string;
					parentWorkItemId?: string;
					titleContains?: string;
					mattersThrough?: string;
					needsProject?: true;
					awaitingApprovalBy?: string;
					limit?: number;
					offset?: number;
			  }
			| undefined,
	) => {
		const items = localSearchWorkItems();
		return paginate(
			items
				.filter(
					(row) =>
						(input?.parentWorkItemId === undefined ||
							row.parentWorkItemId === input.parentWorkItemId) &&
						// Handed-in work that waits for a person's approval, as the API reads it.
						(input?.awaitingApprovalBy === undefined ||
							(row.disposition === "accepted" &&
								row.handedInAt !== null &&
								(row.reviewPolicy as string) === "approval" &&
								row.reviewerType === "user")) &&
						(!input?.needsProject ||
							(row.metadata?.needsProject === true &&
								!LOCAL_PROJECT_MOVES.has(row.id))) &&
						(input?.mattersThrough === undefined ||
							row.priority === "urgent" ||
							row.priority === "high" ||
							([row.deadline, row.dueDate] as (string | null)[]).some(
								(due) => due != null && due <= input.mattersThrough!,
							)) &&
						(input?.disposition === undefined ||
							row.disposition === input.disposition) &&
						row.disposition !== input?.excludeDisposition &&
						(input?.archived === undefined ||
							(row.disposition === "completed" &&
								LOCAL_TASK_ARCHIVES.has(row.id)) === input.archived) &&
						(!input?.openOnly ||
							row.disposition === "proposed" ||
							row.disposition === "accepted") &&
						matchesWorkGroup(row.id, input) &&
						(!input?.goalId ||
							row.objectiveId === input.goalId ||
							PROJECTS.some(
								(project) =>
									project.id === row.projectId &&
									project.objectiveId === input.goalId,
							)) &&
						(input?.workKind === undefined ||
							row.workKind === input.workKind) &&
						(input?.projectId === undefined ||
							row.projectId === input.projectId) &&
						(input?.workspaceId === undefined ||
							row.workspaceId === input.workspaceId) &&
						(input?.sourceDocumentId === undefined ||
							LOCAL_TASK_DOCUMENTS.get(row.id) === input.sourceDocumentId) &&
						(input?.idPrefix === undefined ||
							row.id.startsWith(input.idPrefix.toLowerCase())) &&
						(input?.titleContains === undefined ||
							row.title
								.toLowerCase()
								.includes(input.titleContains.toLowerCase())),
				)
				.map((row) => ({
					...row,
					latestAttempt: null,
					archivedAt: LOCAL_TASK_ARCHIVES.get(row.id) ?? null,
				})),
			input,
		);
	},
	"workItems/listTriage": (
		input: { projectId?: string; limit?: number; offset?: number } | undefined,
	) => {
		const now = new Date().toISOString();
		const proposed = WORK_ITEMS.filter(
			(row) =>
				row.disposition === "proposed" && !LOCAL_TRIAGE_EXITS.has(row.id),
		);
		const waiting = proposed.filter(
			(row) => (LOCAL_SNOOZES.get(row.id) ?? "") <= now,
		);
		const counts = new Map<string | null, number>();
		for (const row of waiting)
			counts.set(
				row.projectId ?? null,
				(counts.get(row.projectId ?? null) ?? 0) + 1,
			);
		return {
			...paginate(
				waiting.filter(
					(row) => (row.projectId ?? null) === (input?.projectId ?? null),
				),
				input,
			),
			queues: [...counts].map(([projectId, count]) => ({ projectId, count })),
			snoozed: proposed.length - waiting.length,
		};
	},
	"workItems/listTaskTedis": () => ({
		defaultTediId: TEDI_NOVA,
		data: TEDIS.map(({ id, displayName }) => ({ id, name: displayName })),
	}),
	"workItems/updateSpecification": (
		input: {
			id: string;
			title?: string;
			description?: string;
			projectId?: string;
			workspaceId?: string | null;
			executorReference?: { type: string; id: string };
			expectedWorkItemVersion?: number;
		} & Parameters<typeof changeLocalRepeat>[0],
		_origin?: string,
		_guest?: string,
		samplePerson?: string,
	) => {
		if (input.dueDate != null && !localDueDate.safeParse(input.dueDate).success)
			throw new RpcError("BAD_REQUEST", "Enter a valid due date");
		const repeating = changeLocalRepeat(input);
		if (repeating) return repeating;
		const item = WORK_ITEMS.find((row) => row.id === input.id);
		if (!item) throw new RpcError("NOT_FOUND", "Work item not found");
		if (input.projectId && !PROJECTS.some((row) => row.id === input.projectId))
			throw new RpcError("NOT_FOUND", "Project not found");
		if (
			input.title !== undefined ||
			input.description !== undefined ||
			input.dueDate !== undefined ||
			input.workspaceId !== undefined
		) {
			if (
				input.expectedWorkItemVersion !== undefined &&
				input.expectedWorkItemVersion !== item.version
			) {
				const saved = localTaskSaves.get(item.id);
				throw new RpcError(
					"CONFLICT",
					"The task changed before the details could be saved",
					{
						expectedWorkItemVersion: input.expectedWorkItemVersion,
						currentWorkItemVersion: item.version,
						changes: [],
						changesTruncated: false,
						...(saved &&
							saved.version === item.version &&
							input.expectedWorkItemVersion < item.version && {
								savedByName: saved.name,
							}),
					},
				);
			}
			if (input.dueDate !== undefined) item.dueDate = input.dueDate;
			if (input.workspaceId !== undefined) item.workspaceId = input.workspaceId;
			if (input.title !== undefined) item.title = input.title;
			if (input.description !== undefined) item.description = input.description;
			item.version += 1;
			localTaskSaves.set(item.id, {
				version: item.version,
				name:
					samplePerson === "demo-alex"
						? sampleMembers[1]!.name
						: ORG_MEMBERSHIP.member.name,
			});
		}
		if (input.executorReference)
			LOCAL_EXECUTORS.set(item.id, input.executorReference);
		if (input.accountableOwnerType && input.accountableOwnerId) {
			item.accountableOwnerType = input.accountableOwnerType;
			item.accountableOwnerId = input.accountableOwnerId;
			item.version += 1;
		}
		// A moved task only leaves "Needs a project" on the sample board.
		if (!input.projectId) return item;
		LOCAL_PROJECT_MOVES.set(item.id, input.projectId);
		return {
			...item,
			projectId: input.projectId,
			metadata: null,
			version: item.version + 1,
		};
	},
	"workItems/repeat": repeatLocalTask,
	"workItems/listRepeatRuns": localRepeatRuns,
	"workItems/decline": (input: { id: string }) => cancelLocalProposal(input.id),
	"workItems/markDuplicate": (input: {
		id: string;
		duplicateOfWorkItemId: string;
	}) => {
		if (!WORK_ITEMS.some((row) => row.id === input.duplicateOfWorkItemId))
			throw new RpcError("NOT_FOUND", "Work item not found");
		return cancelLocalProposal(input.id);
	},
	"workItems/snooze": (input: { id: string; until: string | null }) => {
		const item = localProposal(input.id);
		if (input.until) LOCAL_SNOOZES.set(item.id, input.until);
		else LOCAL_SNOOZES.delete(item.id);
		return {
			...item,
			metadata: input.until ? { triageSnoozedUntil: input.until } : {},
		};
	},
	// Work item detail: the record and its project brief; the ledgers are empty.
	"workItems/listWorkItemSources": (
		input: Pagination & { workItemId?: string },
	) => {
		const id = input.workItemId;
		const sources = id ? localTaskFileSources(id) : [];
		const documentId = id && LOCAL_TASK_DOCUMENTS.get(id);
		const document =
			id && documentId
				? {
						id: documentId,
						orgId: ORG_ID,
						projectId: null,
						workItemId: id,
						provider: "tedix-output",
						externalId: documentId,
						externalUrl: `/outputs/${documentId}`,
						title: findOutput(documentId).title,
						kind: "document",
						state: "current",
						contentHash: null,
						lastCheckedAt: null,
						lastChangedAt: null,
						missingSinceAt: null,
						tombstonedAt: null,
						attributedTo: null,
						metadata: null,
						createdAt: T0,
						updatedAt: null,
					}
				: null;
		return {
			...paginate(document ? [...sources, document] : sources, input),
			freshness: {
				byState: {},
				total: 0,
				oldestCheckedAt: null,
				neverChecked: 0,
			},
		};
	},
	"workItems/getById": (input: { id: string }) => {
		const repeating = repeatingWorkItem(input.id);
		const workItem =
			repeating?.workItem ??
			localSearchWorkItems().find((row) => row.id.startsWith(input.id)) ??
			MAP_WORK_ITEMS.find((row) => row.id === input.id);
		if (!workItem) throw new RpcError("NOT_FOUND", "Work item not found");
		const project =
			PROJECTS.find((row) => row.id === workItem.projectId) ??
			workMapFixture().projects.find((row) => row.id === workItem.projectId);
		const executor = LOCAL_EXECUTORS.get(workItem.id);
		const comments = localSearchTaskComments(workItem.id);
		return {
			...repeating,
			workItem: {
				...workItem,
				archivedAt: LOCAL_TASK_ARCHIVES.get(workItem.id) ?? null,
				...(executor
					? { executorType: executor.type, executorId: executor.id }
					: {}),
			},
			project: project
				? {
						id: project.id,
						name: project.name,
						description: "description" in project ? project.description : null,
					}
				: null,
			epics: localCases().filter((workCase) =>
				LOCAL_CASE_ITEMS.some(
					(item) =>
						item.caseId === workCase.id && item.workItemId === workItem.id,
				),
			),
			comments,
			commentCount: comments.length,
			commentsNextCursor: null,
			evidence: [],
			evidenceNextCursor: null,
		};
	},
	"workItems/listComments": (input: {
		id: string;
		focusCommentId?: string;
		cursor?: { at: string; id: string };
	}) => {
		const comments = localSearchTaskComments(commentTaskId(input.id)).filter(
			(comment) =>
				!input.cursor &&
				(!input.focusCommentId || comment.id === input.focusCommentId),
		);
		return { comments, commentsNextCursor: null };
	},
	"workItems/getMany": ({ ids }: { ids: string[] }) => {
		const byId = new Map(localSearchWorkItems().map((item) => [item.id, item]));
		const uniqueIds = [...new Set(ids.map((id) => id.toLowerCase()))];
		return {
			items: uniqueIds.flatMap((id) => byId.get(id) ?? []),
			missingIds: uniqueIds.filter((id) => !byId.has(id)),
		};
	},
	"workItems/matchRules": (input: { id: string }) => ({
		workItemId: input.id,
		checked: 0,
		rules: [],
	}),
	"workItems/getReadiness": (input: { id: string }) => {
		const proposed = WORK_ITEMS.find(
			(row) => row.id === input.id && row.disposition === "proposed",
		);
		if (proposed)
			return {
				workItemId: proposed.id,
				state: "not_accepted",
				ready: false,
				reasons: [
					{ code: "not_accepted", detail: "Task has not been accepted" },
				],
				derivedAt: T5,
				gates: [],
			};
		const item = MAP_WORK_ITEMS.find((row) => row.id === input.id);
		const state =
			item?.disposition === "completed"
				? "terminal"
				: item?.description
					? "dependencies_blocked"
					: "ready";
		return {
			workItemId: input.id,
			state,
			ready: state === "ready",
			reasons:
				state === "ready"
					? []
					: [{ code: state, detail: item?.description ?? "Completed" }],
			derivedAt: T5,
			gates: [],
		};
	},
	// Sample Work was filed by people, so Tedix recorded no proposal verdict.
	"workItems/getProposalVerdict": () => null,
	// The sample company has no failed or expired Work to recover.
	"workItems/listRecoveryProjection": () => ({
		data: [],
		nextCursor: null,
		hasMore: false,
		observedAt: new Date().toISOString(),
	}),
	// Accepted queue: items with a live attempt read as already running.
	"workItems/listReadinessProjection": (
		input:
			| {
					projectId?: string;
					workKind?: string;
					limit?: number;
					workItemIds?: string[];
			  }
			| undefined,
	) => {
		const rows = WORK_ITEMS.filter(
			(row) =>
				row.disposition === "accepted" &&
				(input?.workItemIds === undefined ||
					input.workItemIds.includes(row.id)) &&
				(input?.projectId === undefined || row.projectId === input.projectId) &&
				(input?.workKind === undefined || row.workKind === input.workKind),
		);
		const limit = input?.limit ?? 25;
		return {
			data: rows.slice(0, limit).map((row) => {
				const running = WORK_ATTEMPTS.some(
					(attempt) => attempt.workItemId === row.id,
				);
				return {
					workItem: {
						...workItemSummary(row),
						createdAt: row.createdAt,
						updatedAt: row.updatedAt,
					},
					readiness: {
						workItemId: row.id,
						state: running ? ("already_running" as const) : ("ready" as const),
						ready: !running,
						reasons: running
							? [
									{
										code: "already_running" as const,
										detail: "An attempt is already running.",
									},
								]
							: [],
						derivedAt: T5,
						gates: [],
					},
				};
			}),
			nextCursor: null,
			hasMore: rows.length > limit,
			observedAt: T5,
		};
	},
	...machineHandlers,
	...attemptHandlers,
	...projectHandlers,
};
