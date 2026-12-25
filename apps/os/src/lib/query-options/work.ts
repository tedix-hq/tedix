import { LIVE_QUERY_META } from "@/lib/live-meta";
import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import { osApi, osWorkListReadApi } from "@/lib/api";
import { osQuery, type ClientInput } from "@/lib/os-query-options";
import type { WorkFactoryCursor } from "./work-detail";

export {
	attemptRepositoryLogQueryOptions,
	attemptRepositoryTreeQueryOptions,
	repositoryCandidateQueryOptions,
	WORK_APPROVALS_LIMIT,
	WORK_ITEM_LEDGER_LIMIT,
	workApprovalsQueryOptions,
	workCaseDetailQueryOptions,
	workEvidencePreviewQueryOptions,
	workItemAttemptsQueryOptions,
	workItemBlockersQueryOptions,
	workItemChildrenQueryOptions,
	workItemCommentsQueryOptions,
	workItemDetailQueryOptions,
	workItemEventsQueryOptions,
	workItemEvidenceQueryOptions,
	workItemPendingApprovalsQueryOptions,
	workItemReadinessQueryOptions,
	workItemRelationPagesQueryOptions,
	workItemRoutingModeQueryOptions,
	workItemRunStepsQueryOptions,
	workItemsAwaitingMyApprovalQueryOptions,
	workPendingApprovalsQueryOptions,
	workProposalVerdictQueryOptions,
	workRepositoryReviewQueryOptions,
	workstationInspectionStatusQueryOptions,
	workstationPreviewQueryOptions,
	type WorkFactoryCursor,
} from "./work-detail";

export const GOALS_PAGE_LIMIT = 100;

export const workItemListQueryOptions = (
	input: ClientInput<typeof osApi.workItems.list>,
) => osQuery.workItems.list.queryOptions({ meta: LIVE_QUERY_META, input });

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
		meta: LIVE_QUERY_META,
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
		meta: LIVE_QUERY_META,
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

export const WORK_QUEUE_LIMIT = 25;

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

export const projectActiveAttemptsQueryOptions = (projectId: string) =>
	osQuery.workItems.listAttemptProjection.queryOptions({
		input: {
			projectId,
			runtimeStates: ["queued", "running", "waiting", "retrying"],
			limit: 100,
		},
		meta: LIVE_QUERY_META,
	});

/** The dependency graph's scoped slice of the same list procedure. */
export const workGraphItemsQueryOptions = (
	scope: { projectId?: string },
	limit: number,
) => workItemListQueryOptions({ ...scope, limit });

export const WORKSPACE_WORK_PAGE_SIZE = 100;

/** One page of a project's open Work, read again on every live notice. */
export const workspaceOpenWorkQueryOptions = (
	projectId: string,
	page: number,
	openOrFinishedSince?: string,
) =>
	workItemListQueryOptions({
		projectId,
		openOnly: true,
		offset: page * WORKSPACE_WORK_PAGE_SIZE,
		limit: WORKSPACE_WORK_PAGE_SIZE,
		includeRelationships: true,
		...(openOrFinishedSince ? { openOrFinishedSince } : {}),
	});

/** One page of a project's finished Work, newest first. Not live: a project's
 * history can be thousands of items. Without a disposition the page can also
 * hold accepted Work, because one request cannot name two dispositions. */
export const workspaceFinishedWorkQueryOptions = (
	projectId: string,
	page: number,
	{
		disposition,
		...filters
	}: Pick<
		ClientInput<typeof osApi.workItems.list>,
		"disposition" | "epicId" | "titleContains" | "openOrFinishedSince"
	>,
) =>
	osQuery.workItems.list.queryOptions({
		input: {
			projectId,
			...(disposition ? { disposition } : { excludeDisposition: "proposed" }),
			sortBy: "completion",
			offset: page * WORKSPACE_WORK_PAGE_SIZE,
			limit: WORKSPACE_WORK_PAGE_SIZE,
			includeRelationships: true,
			...filters,
		},
	});

export const workItemRelationsQueryOptions = (
	scope: { projectId?: string },
	limit: number,
) =>
	osQuery.workItems.listRelations.queryOptions({ input: { ...scope, limit } });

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

export const WORK_INTERACTIONS_LIMIT = 50;

export const WORK_CAPACITY_LIMIT = 50;

export const workCaseListQueryOptions = (
	input: ClientInput<typeof osApi.workItems.listCases> = {
		limit: WORK_CASES_LIMIT,
	},
) => osQuery.workItems.listCases.queryOptions({ input });

export const goalListQueryOptions = () =>
	osQuery.tediObjectives.list.infiniteOptions({
		meta: LIVE_QUERY_META,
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
		meta: LIVE_QUERY_META,
		input: (cursor: { at: string; id: string } | undefined) => ({
			limit: WORK_CASES_LIMIT,
			...(cursor ? { cursor } : {}),
		}),
		initialPageParam: undefined as { at: string; id: string } | undefined,
		getNextPageParam: (page) => page.nextCursor ?? undefined,
	});
