import type * as z from "zod";
import type { KernelTraceBundleFileNameSchema } from "@tedix/api-contract/contracts/harness";
import { osQuery } from "@/lib/os-query-options";

export const activeHarnessVersionQueryOptions = (tediId: string) =>
	osQuery.harness.getActiveHarnessVersion.queryOptions({ input: { tediId } });

/** Harness versions of one tedi. Read-only: promotion is a separate write. */
export const harnessVersionsQueryOptions = (tediId: string) =>
	osQuery.harness.listHarnessVersions.queryOptions({
		input: { tediId, limit: 100 },
	});

/** Components of one harness version that differ from the tedi's active version. */
export const harnessCompareQueryOptions = (
	tediId: string,
	candidateHarnessVersionId: string,
) =>
	osQuery.harness.compareHarnessVersions.queryOptions({
		input: { tediId, candidateHarnessVersionId },
	});

/** Eval summary and promotion-gate decision of one harness version. */
export const harnessEvalSummaryQueryOptions = (
	tediId: string,
	harnessVersionId: string,
) =>
	osQuery.harness.getEvalSummaryForVersion.queryOptions({
		input: { tediId, harnessVersionId },
	});

/** Recent trace bundles one harness version produced, newest first. */
export const harnessTraceBundlesQueryOptions = (
	tediId: string,
	harnessVersionId: string,
) =>
	osQuery.harness.listTraceBundles.queryOptions({
		input: { tediId, harnessVersionId, limit: 5 },
	});

export const kernelTraceBundlesQueryOptions = (limit: number) =>
	osQuery.harness.listKernelTraceBundles.queryOptions({
		input: { limit, includeSize: true },
	});

export const kernelTraceBundleFileQueryOptions = (
	organizationId: string,
	runId: string,
	fileName: z.infer<typeof KernelTraceBundleFileNameSchema>,
) =>
	osQuery.harness.readKernelTraceBundleFile.queryOptions({
		input: { organizationId, runId, fileName },
	});

/** Per-case eval results one harness version recorded, newest first. */
export const harnessEvalResultsQueryOptions = (
	tediId: string,
	harnessVersionId: string,
) =>
	osQuery.harness.listEvalResults.queryOptions({
		input: { tediId, harnessVersionId, limit: 200 },
	});

/** Eval runs of one tedi across its harness versions. */
export const harnessEvalRunsQueryOptions = (tediId: string) =>
	osQuery.harness.listEvalRuns.queryOptions({
		input: { tediId, limit: 100 },
	});
