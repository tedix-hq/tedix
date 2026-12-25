import { LIVE_QUERY_META } from "@/lib/live-meta";
import type { osApi } from "@/lib/api";
import { osQuery, type ClientInput } from "@/lib/os-query-options";

export const workflowRunInspectQueryOptions = (runId: string) =>
	osQuery.skills.inspectWorkflowRun.queryOptions({
		input: { runId },
		meta: LIVE_QUERY_META,
	});

export const runSensitiveDataLatchQueryOptions = (runId: string) =>
	osQuery.skills.getRunSensitiveDataLatch.queryOptions({
		input: { runRef: { kind: "skill_run", id: runId } },
	});

export const runUsefulnessQueryOptions = (runId: string) =>
	osQuery.skills.getRunUsefulness.queryOptions({ input: { runId } });

export const workflowStepRecordsQueryOptions = (runId: string) =>
	osQuery.skills.listWorkflowSteps.queryOptions({
		input: { runId },
		meta: LIVE_QUERY_META,
	});

export const workflowRunTimelineQueryOptions = (runId: string) =>
	osQuery.skills.getWorkflowRunTimeline.queryOptions({
		input: { runId },
		meta: LIVE_QUERY_META,
	});

export const workflowRunArtifactQueryOptions = (runId: string, path: string) =>
	osQuery.skills.getRunArtifact.queryOptions({ input: { runId, path } });

export const runArtifactsQueryOptions = (runId: string) =>
	osQuery.skills.listRunArtifacts.queryOptions({
		input: { runId },
		meta: LIVE_QUERY_META,
	});

/** The engine-verified retry inbox — restartId is epoch-bound, never inferred. */
export const workflowRetryCandidatesQueryOptions = () =>
	osQuery.skills.listWorkflowRetryCandidates.queryOptions({ input: {} });

/**
 * Rationale reads carry no runId: the contract exposes no such filter, so a
 * run's detail lists the tedi's recent records and matches client-side. The
 * generated key therefore encodes tedi + page size only, and two runs of one
 * tedi correctly share the entry.
 */
export const RUN_RATIONALE_LIMIT = 100;

export const rationaleListQueryOptions = (
	input: ClientInput<typeof osApi.rationaleRecords.list>,
) => osQuery.rationaleRecords.list.queryOptions({ input });

export const tediRationaleQueryOptions = (tediId: string, limit: number) =>
	rationaleListQueryOptions({ tediId, limit });
