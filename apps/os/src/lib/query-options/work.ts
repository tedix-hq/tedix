import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import { queryOptions, type QueryClient } from "@tanstack/react-query";
import {
	repositoryInspectionRetryDelay,
	retryRepositoryInspection,
} from "@/lib/work-refresh";
import { osApi, osWorkListReadApi } from "@/lib/api";
import { readWorkRunSteps, WORK_RUN_STEP_PAGE } from "@/lib/work-run-steps";
import { osQuery, type ClientInput } from "@/lib/os-query-options";

export const GOALS_PAGE_LIMIT = 100;

export const workItemListQueryOptions = (
	input: ClientInput<typeof osApi.workItems.list>,
) => osQuery.workItems.list.queryOptions({ input });

// Created on first use, so tests that stub `@/lib/api` need not supply it.
let workListRead: typeof osQuery | undefined;

const workListReadQuery = () =>
	(workListRead ??= createTanstackQueryUtils(osWorkListReadApi));

export const workDashboardReadyQueryOptions = (
	scope: Pick<
		ClientInput<typeof osApi.workItems.list>,
		"projectId" | "goalId" | "epicId"
	> = {},
) =>
	workListReadQuery().workItems.list.queryOptions({
		input: {
			...scope,
			disposition: "accepted",
			readiness: "ready",
			includeCapabilityBlockers: true,
			groupReadyByProject:
				scope.projectId || scope.goalId || scope.epicId ? undefined : true,
			limit: 1,
		},
		select: ({ readinessCounts, readyByProject }) => ({
			count: readinessCounts?.ready,
			truncated: readinessCounts?.truncated,
			capabilityBlockers: readinessCounts?.capabilityBlockers,
			byProject: readyByProject,
		}),
	});

/** All work: 100 newest items per page under the same server-side filters.
 * Same cache keys as `osQuery.workItems.list`, with the longer Work list
 * timeout so a readiness first page is not cut off and retried. */
export const workItemPagesQueryOptions = (
	filters: Pick<
		ClientInput<typeof osApi.workItems.list>,
		| "disposition"
		| "excludeDisposition"
		| "openOnly"
		| "withoutWorkGroup"
		| "goalId"
		| "projectId"
		| "epicId"
		| "executor"
		| "readiness"
		| "includeReadiness"
		| "waitingFor"
		| "includeWaitingFor"
		| "titleContains"
		| "priority"
		| "accountableOwnerId"
		| "workKind"
		| "includeCost"
	>,
) =>
	workListReadQuery().workItems.list.infiniteOptions({
		input: (offset: number) => ({
			...filters,
			includeDelivery: true,
			limit: 100,
			offset,
		}),
		initialPageParam: 0,
		getNextPageParam: (page) =>
			page.pagination.hasMore
				? page.pagination.offset + page.data.length
				: undefined,
	});

/** Triage: one queue of proposals plus how much waits in every queue. */
export const workTriageQueryOptions = (projectId?: string) =>
	osQuery.workItems.listTriage.queryOptions({
		input: { ...(projectId ? { projectId } : {}), limit: 100, offset: 0 },
	});

/** Triage: accepted work kept without a project. */
export const workNeedsProjectQueryOptions = () =>
	osQuery.workItems.list.queryOptions({
		input: {
			disposition: "accepted",
			needsProject: true,
			limit: 50,
			offset: 0,
		},
	});

export const workItemDetailQueryOptions = (id: string) =>
	osQuery.workItems.getById.queryOptions({ input: { id } });

export const workItemCommentsQueryOptions = (
	id: string,
	cursor?: { at: string; id: string },
) =>
	osQuery.workItems.listComments.queryOptions({
		input: { id, cursor },
		enabled: cursor !== undefined,
	});

/** Direct sub-tasks of one Work Item. */
export const workItemChildrenQueryOptions = (parentWorkItemId: string) =>
	workItemListQueryOptions({ parentWorkItemId, limit: 50 });

/** The one row for this Work Item, with the tasks it is waiting for. */
export const workItemBlockersQueryOptions = (id: string) =>
	workItemListQueryOptions({
		idPrefix: id,
		includeRelationships: true,
		limit: 1,
	});

export const workItemReadinessQueryOptions = (id: string) =>
	osQuery.workItems.getReadiness.queryOptions({ input: { id } });

export const workProposalVerdictQueryOptions = (id: string) =>
	osQuery.workItems.getProposalVerdict.queryOptions({ input: { id } });

export type WorkFactoryCursor = { at: string; id: string };

export const WORK_QUEUE_LIMIT = 25;

export const WORK_ITEM_LEDGER_LIMIT = 50;

/** Readiness of up to 50 accepted Work Items, from the check runners use. */
export const workItemsReadinessQueryOptions = (workItemIds: string[]) =>
	osQuery.workItems.listReadinessProjection.queryOptions({
		input: { workItemIds, limit: 50 },
	});

export const workReadinessProjectionQueryOptions = (
	cursor?: WorkFactoryCursor,
) =>
	osQuery.workItems.listReadinessProjection.queryOptions({
		input: {
			limit: WORK_QUEUE_LIMIT,
			...(cursor ? { cursor } : {}),
		},
	});

export const workItemAttemptsQueryOptions = (
	id: string,
	cursor?: WorkFactoryCursor,
) =>
	osQuery.workItems.listAttempts.queryOptions({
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

export const projectActiveAttemptsQueryOptions = (projectId: string) =>
	osQuery.workItems.listAttemptProjection.queryOptions({
		input: {
			projectId,
			runtimeStates: ["queued", "running", "waiting", "retrying"],
			limit: 100,
		},
		refetchInterval: 30_000,
	});

/** The routing mode a run of this Work Item uses, and where it is set. */
export const workItemRoutingModeQueryOptions = (workItemId: string) =>
	osQuery.routingMode.resolve.queryOptions({ input: { workItemId } });

export const workItemEventsQueryOptions = (id: string) =>
	osQuery.workItems.listEvents.queryOptions({ input: { id, limit: 100 } });

/** The dependency graph's scoped slice of the same list procedure. */
export const workGraphItemsQueryOptions = (
	scope: { projectId?: string },
	limit: number,
) => workItemListQueryOptions({ ...scope, limit });

export const WORKSPACE_WORK_PAGE_SIZE = 100;

export const workspaceWorkItemsQueryOptions = (
	projectId: string,
	offset = 0,
	openOrFinishedSince?: string,
) =>
	workItemListQueryOptions({
		projectId,
		offset,
		limit: WORKSPACE_WORK_PAGE_SIZE,
		includeRelationships: true,
		...(openOrFinishedSince ? { openOrFinishedSince } : {}),
	});

export const workItemRelationsQueryOptions = (
	scope: { projectId?: string },
	limit: number,
) =>
	osQuery.workItems.listRelations.queryOptions({ input: { ...scope, limit } });

/** Outgoing links from a Work Item, including links beyond the detail preview. */
export const workItemRelationPagesQueryOptions = (workItemId: string) =>
	osQuery.workItems.listRelations.infiniteOptions({
		input: (offset: number) => ({ workItemId, limit: 50, offset }),
		initialPageParam: 0,
		getNextPageParam: (page, _pages, offset) =>
			page.truncated ? offset + page.relations.length : undefined,
	});

/** Verification results (completed, reopened, would-block) for a window of up to 90 days. */
export const workVerificationOutcomesQueryOptions = (window: {
	since: string;
	until: string;
}) => osQuery.workItems.getVerificationOutcomes.queryOptions({ input: window });

/** Settled Attempt outcomes per task kind for a window. */
export const workAttemptOutcomesQueryOptions = (window: {
	since: string;
	until: string;
}) =>
	osQuery.workItems.getAttemptOutcomeSummary.queryOptions({
		input: { ...window, limit: 1000 },
	});

/** Latest failed or rejected Attempts, newest first, each carrying its Work item. */
export const workFailedAttemptsQueryOptions = (limit = 20) =>
	osQuery.workItems.listAttemptProjection.queryOptions({
		input: {
			outcomes: ["failed", "rejected"],
			includeLaneState: false,
			limit,
		},
	});

/** Coherence report: duplicates, idle accepted work, naming and expired runs. */
export const workGraphHealthQueryOptions = () =>
	osQuery.workItems.getWorkGraphHealth.queryOptions({ input: {} });

/** Blocked-work ranking: the blockers holding up the most downstream work. */
export const orgGraphHealthQueryOptions = (limit = 5) =>
	osQuery.workItems.getOrgGraphHealth.queryOptions({ input: { limit } });

export const WORK_CASES_LIMIT = 50;

export const WORK_APPROVALS_LIMIT = 50;

export const WORK_INTERACTIONS_LIMIT = 50;

export const WORK_CAPACITY_LIMIT = 50;

export const workCaseListQueryOptions = (
	input: ClientInput<typeof osApi.workItems.listCases> = {
		limit: WORK_CASES_LIMIT,
	},
) => osQuery.workItems.listCases.queryOptions({ input });

export const goalListQueryOptions = () =>
	osQuery.tediObjectives.list.infiniteOptions({
		input: (offset: number) => ({ limit: GOALS_PAGE_LIMIT, offset }),
		initialPageParam: 0,
		getNextPageParam: (page, _pages, offset) =>
			page.pagination.hasMore ? offset + page.data.length : undefined,
	});

export const goalCreateMutationOptions = () =>
	osQuery.tediObjectives.create.mutationOptions();

export const goalUpdateMutationOptions = () =>
	osQuery.tediObjectives.update.mutationOptions();

export const goalDeleteMutationOptions = () =>
	osQuery.tediObjectives.delete.mutationOptions();

export const goalEpicListQueryOptions = () =>
	osQuery.workItems.listCases.infiniteOptions({
		input: (cursor: { at: string; id: string } | undefined) => ({
			limit: WORK_CASES_LIMIT,
			...(cursor ? { cursor } : {}),
		}),
		initialPageParam: undefined as { at: string; id: string } | undefined,
		getNextPageParam: (page) => page.nextCursor ?? undefined,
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

export const workApprovalsQueryOptions = (cursor?: {
	at: string;
	id: string;
}) =>
	osQuery.workApprovals.listInbox.queryOptions({
		input: { limit: WORK_APPROVALS_LIMIT, ...(cursor ? { cursor } : {}) },
	});

/** Accepted Work handed in for the viewer's approval. */
export const workItemsAwaitingMyApprovalQueryOptions = () =>
	osQuery.workItems.list.queryOptions({
		input: { awaitingApprovalBy: "me", limit: 50 },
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
