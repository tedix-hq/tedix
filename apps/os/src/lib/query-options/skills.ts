import type { osApi } from "@/lib/api";
import { osQuery, type ClientInput } from "@/lib/os-query-options";

export const SKILL_CATALOG_LIMIT = 50;

export const SKILL_SCHEDULES_LIMIT = 200;

export const WORKFLOW_DEFINITIONS_LIMIT = 50;

export const skillRunHistoryQueryOptions = (limit: number) =>
	osQuery.skills.runWorkflowHistory.queryOptions({ input: { limit } });

/**
 * `summary: true` keeps the catalog light, and the explicit limit/offset are
 * load-bearing: the handler defaults to 20 when the input is omitted.
 */
type PagedSearchInput = { limit: number; offset?: number; query?: string };

function normalizePagedSearch(input: number | PagedSearchInput) {
	return typeof input === "number" ? { limit: input, offset: 0 } : input;
}

export const skillCatalogQueryOptions = (
	input:
		| number
		| (PagedSearchInput &
				Pick<
					ClientInput<typeof osApi.skills.listByOrg>,
					| "excludeArchived"
					| "excludeImprovements"
					| "lifecycleState"
					| "catalogView"
				>),
) =>
	osQuery.skills.listByOrg.queryOptions({
		input: { ...normalizePagedSearch(input), summary: true },
	});

export const skillCatalogPagesQueryOptions = (
	limit: number,
	filter?: Pick<
		ClientInput<typeof osApi.skills.listByOrg>,
		"excludeArchived" | "excludeDrafts" | "excludeImprovements" | "query"
	>,
) =>
	osQuery.skills.listByOrg.infiniteOptions({
		input: (offset: number) => ({ ...filter, limit, offset, summary: true }),
		initialPageParam: 0,
		getNextPageParam: ({ total }, _pages, offset) =>
			offset + limit < total ? offset + limit : undefined,
	});

/** Org-wide pace-layer balance against the 75/20/5 healthy envelope. */
export const skillPortfolioBalanceQueryOptions = () =>
	osQuery.skills.portfolioBalance.queryOptions({ input: {} });

export const skillDetailQueryOptions = (skillId: string) =>
	osQuery.skills.get.queryOptions({ input: { id: skillId } });

export const skillRetrievalOutcomesQueryOptions = (skillId: string) =>
	osQuery.skills.getRetrievalOutcomes.queryOptions({ input: { skillId } });

export const skillMoveMutationOptions = () =>
	osQuery.skills.moveToTedi.mutationOptions();

type SkillRunsInput = ClientInput<typeof osApi.skills.runWorkflowHistory>;

/**
 * One skill's runs, newest first. A status alone, or a filter that is
 * empty, reads the same list the Overview tab and the Draft notice use.
 */
export const skillRunsQueryOptions = (
	skillId: string,
	filter?:
		| SkillRunsInput["status"]
		| Pick<
				SkillRunsInput,
				"status" | "trigger" | "skillRevision" | "startedAfter" | "offset"
		  >,
	limit = 50,
) =>
	osQuery.skills.runWorkflowHistory.queryOptions({
		input: {
			skillId,
			...(typeof filter === "string" ? { status: filter } : filter),
			limit,
		},
	});

export const skillReliabilityQueryOptions = (skillId: string) =>
	osQuery.skills.getWorkflowReliability.queryOptions({
		input: { skillId, limit: 100 },
	});

export const skillRevisionsQueryOptions = (skillId: string) =>
	osQuery.skills.listWorkflowRevisions.queryOptions({
		input: { skillId, limit: 100 },
	});

/** Improvement proposals and adoption history scoped to one skill. */
export const skillWorkflowDraftsQueryOptions = (skillId: string) =>
	osQuery.skills.listByOrg.queryOptions({
		input: { improvementsOf: skillId, limit: 100, offset: 0 },
	});

export const skillRunStatusQueryOptions = (runId: string) =>
	osQuery.skills.runWorkflowStatus.queryOptions({ input: { runId } });

export const skillRunToolCallsQueryOptions = (runId: string) =>
	osQuery.skills.listWorkflowToolCalls.queryOptions({
		input: { runId, includeContent: false, limit: 200, offset: 0 },
	});

export const skillWorkflowRevisionSourceQueryOptions = (runId: string) =>
	osQuery.skills.getWorkflowRevision.queryOptions({
		input: { runId, includeSource: true },
	});

export const skillSavedVersionQueryOptions = (
	skillId: string,
	revision: number,
) =>
	osQuery.skills.getSavedVersion.queryOptions({ input: { skillId, revision } });

/** The files of two versions that ran, older first, to show what changed. */
export const skillWorkflowRevisionCompareQueryOptions = (
	baselineRunId: string,
	candidateRunId: string,
) =>
	osQuery.skills.compareWorkflowRevisions.queryOptions({
		input: { baselineRunId, candidateRunId, includeSource: true },
	});

export const skillSpecificSchedulesQueryOptions = (skillId: string) =>
	osQuery.skills.listWorkflowSchedules.queryOptions({
		input: { skillId, limit: SKILL_SCHEDULES_LIMIT },
	});

type WorkflowCatalogInput = PagedSearchInput &
	Pick<
		ClientInput<typeof osApi.workflows.listDefinitions>,
		"excludeImprovements"
	>;

export const workflowDefinitionsQueryOptions = (
	input: number | WorkflowCatalogInput,
) =>
	osQuery.workflows.listDefinitions.queryOptions({
		input: normalizePagedSearch(input),
	});

/**
 * Definition health is read by Skills, Triggers, and a run's detail with the
 * same limit. One generated key keeps that a single fetch and keeps Triggers'
 * post-run invalidation reaching all three.
 */
export const workflowDefinitionHealthQueryOptions = (
	input: number | WorkflowCatalogInput,
) =>
	osQuery.workflows.listDefinitionHealth.queryOptions({
		input: normalizePagedSearch(input),
	});

/** Pending requests to keep a flow draft as a skill (flow.promote). */
export const skillPromotionRequestsQueryOptions = () =>
	osQuery.tediApprovals.list.queryOptions({
		input: {
			status: "pending",
			actionType: "skill_draft_promotion",
			decidableOnly: true,
			limit: 20,
		},
	});

/**
 * Read-only audit of which skills use an app's tools and which of those tools
 * lack skill coverage or an output schema. Without an app it can only list
 * skills that name no tool.
 */
export const skillToolCoverageQueryOptions = (appId?: string) =>
	osQuery.skills.auditToolCoverage.queryOptions({
		input: { limit: 500, ...(appId ? { appId } : {}) },
	});

export const skillLowQualityQueryOptions = (limit: number, offset: number) =>
	osQuery.skills.auditLowQuality.queryOptions({
		input: { lifecycleStates: ["active", "crystallized"], limit, offset },
	});

/** Active or proven tedi skills an owner or admin can promote to the org library. */
export const skillPromotionCandidatesQueryOptions = () =>
	osQuery.skills.listPromotionCandidates.queryOptions({
		input: { limit: 20 },
	});
