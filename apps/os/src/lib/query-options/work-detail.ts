import { LIVE_QUERY_META } from "@/lib/live-meta";
import type { QueryClient } from "@tanstack/react-query";
import { osApi } from "@/lib/api";
import { osQuery, type ClientInput } from "@/lib/os-query-options";
import {
	repositoryInspectionRetryDelay,
	retryRepositoryInspection,
} from "@/lib/work-refresh";
import { readWorkRunSteps, WORK_RUN_STEP_PAGE } from "@/lib/work-run-steps";

export type WorkFactoryCursor = { at: string; id: string };

export const WORK_ITEM_LEDGER_LIMIT = 50;

export const workItemDetailQueryOptions = (id: string) =>
	osQuery.workItems.getById.queryOptions({
		meta: LIVE_QUERY_META,
		input: { id },
	});

export const workItemCommentsQueryOptions = (
	id: string,
	cursor?: { at: string; id: string },
	focusCommentId?: string,
) =>
	osQuery.workItems.listComments.queryOptions({
		meta: LIVE_QUERY_META,
		input: { id, cursor, ...(focusCommentId && { focusCommentId }) },
		enabled: cursor !== undefined || focusCommentId !== undefined,
	});

/** Runs older than those the task's own read brings. */
export const repeatRunsQueryOptions = (
	id: string,
	cursor: WorkFactoryCursor | undefined,
) =>
	osQuery.workItems.listRepeatRuns.queryOptions({
		meta: LIVE_QUERY_META,
		input: { id, cursor },
		enabled: cursor !== undefined,
	});

/** Direct sub-tasks of one Work Item. */
export const workItemChildrenQueryOptions = (parentWorkItemId: string) =>
	osQuery.workItems.list.queryOptions({
		meta: LIVE_QUERY_META,
		input: { parentWorkItemId, limit: 50 },
	});

/** The one row for this Work Item, with the tasks it is waiting for. */
export const workItemBlockersQueryOptions = (id: string) =>
	osQuery.workItems.list.queryOptions({
		meta: LIVE_QUERY_META,
		input: { idPrefix: id, includeRelationships: true, limit: 1 },
	});

export const workItemReadinessQueryOptions = (id: string) =>
	osQuery.workItems.getReadiness.queryOptions({
		meta: LIVE_QUERY_META,
		input: { id },
	});

export const workProposalVerdictQueryOptions = (id: string) =>
	osQuery.workItems.getProposalVerdict.queryOptions({
		meta: LIVE_QUERY_META,
		input: { id },
	});

export const workItemAttemptsQueryOptions = (
	id: string,
	cursor?: WorkFactoryCursor,
) =>
	osQuery.workItems.listAttempts.queryOptions({
		meta: LIVE_QUERY_META,
		input: {
			id,
			limit: WORK_ITEM_LEDGER_LIMIT,
			...(cursor ? { cursor } : {}),
		},
	});

/**
 * The steps and messages of the newest run on a Work Item. The first read
 * loads the whole run; every later read asks only for the steps after the
 * last one in the cache and adds them (see `readWorkRunSteps`).
 */
export const workItemRunStepsQueryOptions = (
	id: string,
	attemptId?: string,
) => {
	const options = osQuery.workItems.listAttemptSteps.queryOptions({
		input: {
			id,
			limit: WORK_RUN_STEP_PAGE,
			...(attemptId ? { attemptId } : {}),
		},
	});
	return {
		...options,
		queryFn: ({ client }: { client: QueryClient }) =>
			readWorkRunSteps(
				(page) =>
					osApi.workItems.listAttemptSteps({
						id,
						limit: WORK_RUN_STEP_PAGE,
						...page,
						...(attemptId ? { attemptId } : {}),
					}),
				client.getQueryData(options.queryKey),
			),
	};
};

export const repositoryCandidateQueryOptions = (
	id: string,
	attemptId: string,
) =>
	osQuery.workItems.readRepositoryCandidate.queryOptions({
		input: { id, attemptId },
	});

export const workstationInspectionStatusQueryOptions = (
	id: string,
	attemptId: string,
) =>
	osQuery.workItems.inspectAttemptRepository.queryOptions({
		input: { id, attemptId, operation: "status" },
		retry: retryRepositoryInspection,
		retryDelay: repositoryInspectionRetryDelay,
	});

export const workstationPreviewQueryOptions = (id: string, attemptId: string) =>
	osQuery.workItems.openAttemptWorkstationPreview.queryOptions({
		input: { id, attemptId },
		retry: false,
		refetchOnWindowFocus: false,
	});

export const attemptRepositoryLogQueryOptions = (
	id: string,
	attemptId: string,
	ref?: string,
) =>
	osQuery.workItems.readAttemptRepository.queryOptions({
		input: {
			id,
			attemptId,
			operation: "log",
			...(ref ? { ref } : {}),
			limit: 25,
			offset: 0,
		},
	});

export const attemptRepositoryTreeQueryOptions = (
	id: string,
	attemptId: string,
	ref: string,
	path?: string,
) =>
	osQuery.workItems.readAttemptRepository.queryOptions({
		input: {
			id,
			attemptId,
			operation: "tree",
			ref,
			...(path ? { path } : {}),
		},
	});

export const workRepositoryReviewQueryOptions = (
	input: ClientInput<typeof osApi.workItems.reviewAttemptRepository>,
) => osQuery.workItems.reviewAttemptRepository.queryOptions({ input });

export const workItemEvidenceQueryOptions = (
	id: string,
	cursor?: WorkFactoryCursor,
) =>
	osQuery.workItems.listEvidence.queryOptions({
		meta: LIVE_QUERY_META,
		input: {
			id,
			limit: WORK_ITEM_LEDGER_LIMIT,
			...(cursor ? { cursor } : {}),
		},
	});

export const workEvidencePreviewQueryOptions = (
	id: string,
	evidenceId: string,
) =>
	osQuery.workItems.previewEvidence.queryOptions({ input: { id, evidenceId } });

/** The routing mode a run of this Work Item uses, and where it is set. */
export const workItemRoutingModeQueryOptions = (workItemId: string) =>
	osQuery.routingMode.resolve.queryOptions({ input: { workItemId } });

/** One page of history, newest first. Pages before a sequence never change. */
export const workItemEventsQueryOptions = (
	id: string,
	beforeSequence?: number,
) =>
	osQuery.workItems.listEvents.queryOptions({
		...(beforeSequence === undefined ? { meta: LIVE_QUERY_META } : {}),
		input: { id, order: "newest_first", beforeSequence, limit: 100 },
	});

/** Outgoing links from a Work Item, including links beyond the detail preview. */
export const workItemRelationPagesQueryOptions = (workItemId: string) =>
	osQuery.workItems.listRelations.infiniteOptions({
		input: (offset: number) => ({ workItemId, limit: 50, offset }),
		initialPageParam: 0,
		getNextPageParam: (page, _pages, offset) =>
			page.truncated ? offset + page.relations.length : undefined,
	});

export const workCaseDetailQueryOptions = (
	caseId: string,
	itemCursor?: string,
) =>
	osQuery.workItems.getCase.queryOptions({
		input: {
			caseId,
			itemLimit: 50,
			includeTimeline: true,
			...(itemCursor ? { itemCursor } : {}),
		},
	});

export const WORK_APPROVALS_LIMIT = 50;

export const workApprovalsQueryOptions = (cursor?: {
	at: string;
	id: string;
}) =>
	osQuery.workApprovals.listInbox.queryOptions({
		input: { limit: WORK_APPROVALS_LIMIT, ...(cursor ? { cursor } : {}) },
	});

/** Accepted Work handed in for the viewer's approval. */
export const workItemsAwaitingMyApprovalQueryOptions = (
	scope?: Pick<
		ClientInput<typeof osApi.workItems.list>,
		"projectId" | "epicId" | "withoutWorkGroup" | "titleContains"
	>,
) =>
	osQuery.workItems.list.queryOptions({
		input: { ...scope, awaitingApprovalBy: "me", limit: 50 },
		meta: LIVE_QUERY_META,
	});

/** The open approval requests for one Work Item that the viewer decides. */
export const workItemPendingApprovalsQueryOptions = (workItemId: string) =>
	osQuery.workApprovals.listInbox.queryOptions({
		input: { workItemId, statuses: ["pending"], limit: 5 },
	});

/** Pending decisions only, so history on the inbox's first page cannot hide one. */
export const workPendingApprovalsQueryOptions = () =>
	osQuery.workApprovals.listInbox.queryOptions({
		input: { limit: 100, statuses: ["pending"] },
		// Share the no-retry policy with route prefetch; a failed prefetch must
		// not repeat when both the sidebar and the Needs you page mount.
		retry: false,
		retryOnMount: false,
	});
