import { coreTable } from "../core-store/client";
import { jsonParameter } from "../core-store/dialect";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import {
	ELIGIBLE_BUILTIN_GRAPH_RETRIEVAL_IDENTITY,
	ELIGIBLE_BUILTIN_GRAPH_RETRIEVAL_SEED,
	type GraphBenchmarkAggregateMetrics,
	type GraphRetrievalBenchmarkResult,
	type GraphRetrievalBenchmarkRun,
	graphRetrievalBenchmarkRuns as schemaGraphRetrievalBenchmarkRuns,
	graphRetrievalBenchmarkSuites as schemaGraphRetrievalBenchmarkSuites,
} from "../schema/graph-retrieval-benchmarks";
import {
	GraphRetrievalBenchmarkError,
	isEligiblePathGraphRetrievalBenchmarkCase,
	listGraphRetrievalBenchmarkCases,
} from "./benchmark-suites";
import { listGraphRetrievalBenchmarkResults } from "./benchmark-results";
import { aggregateGraphRetrievalCases } from "./graph-retrieval-benchmark-scorer/metrics";
import { matchesCertifiedGraphBenchmarkProjectionSnapshot } from "./graph-retrieval-benchmark-scorer/projection";

export async function completeGraphRetrievalBenchmarkRun(
	db: DbClient,
	input: {
		organizationId: string;
		runId: string;
		traceArtifactUri?: string | null;
		completedAt: string;
	},
): Promise<GraphRetrievalBenchmarkRun> {
	const graphRetrievalBenchmarkRuns = coreTable(
		db,
		schemaGraphRetrievalBenchmarkRuns,
	);
	const graphRetrievalBenchmarkSuites = coreTable(
		db,
		schemaGraphRetrievalBenchmarkSuites,
	);
	const [run] = await db
		.select()
		.from(graphRetrievalBenchmarkRuns)
		.where(
			and(
				eq(graphRetrievalBenchmarkRuns.organizationId, input.organizationId),
				eq(graphRetrievalBenchmarkRuns.id, input.runId),
			),
		)
		.limit(1);
	if (!run) {
		throw new GraphRetrievalBenchmarkError(
			"run_not_found",
			"Benchmark run was not found",
		);
	}
	if (run.status === "completed") return run;
	if (run.status !== "running") {
		throw new GraphRetrievalBenchmarkError(
			"run_conflict",
			`Benchmark run is ${run.status}`,
		);
	}
	const [suite] = await db
		.select()
		.from(graphRetrievalBenchmarkSuites)
		.where(eq(graphRetrievalBenchmarkSuites.id, run.suiteId))
		.limit(1);
	const results = await listGraphRetrievalBenchmarkResults(db, {
		organizationId: input.organizationId,
		runId: input.runId,
		limit: 2000,
	});
	if (!suite || results.length !== suite.caseCount || suite.caseCount === 0) {
		throw new GraphRetrievalBenchmarkError(
			"case_count_mismatch",
			`Run has ${results.length} immutable results for ${suite?.caseCount ?? 0} suite cases`,
		);
	}
	const aggregate = aggregateGraphRetrievalCases(results);
	const [completed] = await db
		.update(graphRetrievalBenchmarkRuns)
		.set({
			status: "completed",
			caseCount: aggregate.caseCount,
			aggregateMetrics: aggregate,
			totalInputTokens: results.reduce(
				(sum, result) => sum + result.inputTokens,
				0,
			),
			totalOutputTokens: results.reduce(
				(sum, result) => sum + result.outputTokens,
				0,
			),
			totalLatencyMs: results.reduce(
				(sum, result) => sum + result.latencyMs,
				0,
			),
			totalCostUsd: results.reduce((sum, result) => sum + result.costUsd, 0),
			traceArtifactUri: input.traceArtifactUri ?? run.traceArtifactUri,
			completedAt: input.completedAt,
		})
		.where(
			and(
				eq(graphRetrievalBenchmarkRuns.id, run.id),
				eq(graphRetrievalBenchmarkRuns.status, "running"),
			),
		)
		.returning();
	if (!completed) {
		throw new GraphRetrievalBenchmarkError(
			"run_conflict",
			"Benchmark run was settled concurrently",
		);
	}
	return completed;
}

function runMatchesEligibleHarness(run: GraphRetrievalBenchmarkRun): boolean {
	return (
		run.retrievalPolicyVersion ===
			ELIGIBLE_BUILTIN_GRAPH_RETRIEVAL_IDENTITY.retrievalPolicyVersion &&
		run.harnessVersionId ===
			ELIGIBLE_BUILTIN_GRAPH_RETRIEVAL_IDENTITY.harnessVersionId &&
		run.modelProvider ===
			ELIGIBLE_BUILTIN_GRAPH_RETRIEVAL_IDENTITY.modelProvider &&
		run.modelId === ELIGIBLE_BUILTIN_GRAPH_RETRIEVAL_IDENTITY.modelId &&
		run.modelVersion === ELIGIBLE_BUILTIN_GRAPH_RETRIEVAL_IDENTITY.modelVersion
	);
}

function completedRunMetrics(results: GraphRetrievalBenchmarkResult[]) {
	const aggregate = aggregateGraphRetrievalCases(results);
	return {
		aggregate,
		totalInputTokens: results.reduce(
			(sum, result) => sum + result.inputTokens,
			0,
		),
		totalOutputTokens: results.reduce(
			(sum, result) => sum + result.outputTokens,
			0,
		),
		totalLatencyMs: results.reduce((sum, result) => sum + result.latencyMs, 0),
		totalCostUsd: results.reduce((sum, result) => sum + result.costUsd, 0),
	};
}

/**
 * Settles both server-executed variants with one SQL UPDATE, making eligibility
 * an atomic property of a complete pair rather than two independent writes.
 * The identity fence prevents a manually-labelled/custom harness from using
 * this path. Manual single-run completion intentionally leaves `eligible=0`.
 */
export async function completeEligibleGraphRetrievalBenchmarkRunPair(
	db: DbClient,
	input: {
		organizationId: string;
		pairedRunKey: string;
		baselineRunId: string;
		graphRunId: string;
		completedAt: string;
	},
): Promise<{
	baselineRun: GraphRetrievalBenchmarkRun;
	graphRun: GraphRetrievalBenchmarkRun;
}> {
	const graphRetrievalBenchmarkRuns = coreTable(
		db,
		schemaGraphRetrievalBenchmarkRuns,
	);
	const graphRetrievalBenchmarkSuites = coreTable(
		db,
		schemaGraphRetrievalBenchmarkSuites,
	);
	const runs = await db
		.select()
		.from(graphRetrievalBenchmarkRuns)
		.where(
			and(
				eq(graphRetrievalBenchmarkRuns.organizationId, input.organizationId),
				eq(graphRetrievalBenchmarkRuns.pairedRunKey, input.pairedRunKey),
				inArray(graphRetrievalBenchmarkRuns.id, [
					input.baselineRunId,
					input.graphRunId,
				]),
			),
		)
		.limit(2);
	const baselineRun = runs.find(
		(run) => run.id === input.baselineRunId && run.variant === "baseline",
	);
	const graphRun = runs.find(
		(run) => run.id === input.graphRunId && run.variant === "graph",
	);
	const validPair =
		baselineRun !== undefined &&
		graphRun !== undefined &&
		baselineRun.suiteId === graphRun.suiteId &&
		baselineRun.suiteChecksum === graphRun.suiteChecksum &&
		baselineRun.seed === ELIGIBLE_BUILTIN_GRAPH_RETRIEVAL_SEED &&
		graphRun.seed === ELIGIBLE_BUILTIN_GRAPH_RETRIEVAL_SEED &&
		matchesCertifiedGraphBenchmarkProjectionSnapshot(
			baselineRun.projectionSnapshot,
			graphRun.projectionSnapshot,
		) &&
		runMatchesEligibleHarness(baselineRun) &&
		runMatchesEligibleHarness(graphRun);
	if (!validPair || !baselineRun || !graphRun) {
		throw new GraphRetrievalBenchmarkError(
			"run_conflict",
			"Only the exact certified built-in baseline/graph pair is eligible for atomic completion",
		);
	}
	if (
		baselineRun.status === "completed" &&
		graphRun.status === "completed" &&
		baselineRun.eligible &&
		graphRun.eligible
	) {
		return { baselineRun, graphRun };
	}
	if (
		baselineRun.status !== "running" ||
		graphRun.status !== "running" ||
		baselineRun.eligible ||
		graphRun.eligible
	) {
		throw new GraphRetrievalBenchmarkError(
			"run_conflict",
			"Eligible paired completion requires both variants to be running or already atomically eligible",
		);
	}

	const [suite] = await db
		.select()
		.from(graphRetrievalBenchmarkSuites)
		.where(
			and(
				eq(graphRetrievalBenchmarkSuites.organizationId, input.organizationId),
				eq(graphRetrievalBenchmarkSuites.id, graphRun.suiteId),
			),
		)
		.limit(1);
	const [benchmarkCases, baselineResults, graphResults] = await Promise.all([
		listGraphRetrievalBenchmarkCases(db, {
			organizationId: input.organizationId,
			suiteId: graphRun.suiteId,
			limit: 1000,
		}),
		listGraphRetrievalBenchmarkResults(db, {
			organizationId: input.organizationId,
			runId: baselineRun.id,
			limit: 2000,
		}),
		listGraphRetrievalBenchmarkResults(db, {
			organizationId: input.organizationId,
			runId: graphRun.id,
			limit: 2000,
		}),
	]);
	if (
		!suite ||
		suite.caseCount === 0 ||
		benchmarkCases.length !== suite.caseCount ||
		baselineResults.length !== suite.caseCount ||
		graphResults.length !== suite.caseCount
	) {
		throw new GraphRetrievalBenchmarkError(
			"case_count_mismatch",
			`Paired runs have ${baselineResults.length}/${graphResults.length} immutable results for ${suite?.caseCount ?? 0} suite cases`,
		);
	}
	if (!benchmarkCases.every(isEligiblePathGraphRetrievalBenchmarkCase)) {
		throw new GraphRetrievalBenchmarkError(
			"run_conflict",
			"Eligible paired completion requires anchors and a nontrivial expected path in every case",
		);
	}
	if (
		baselineResults.some((result) => result.origin !== "builtin") ||
		graphResults.some((result) => result.origin !== "builtin")
	) {
		throw new GraphRetrievalBenchmarkError(
			"run_conflict",
			"Eligible paired completion requires every immutable result to originate from the built-in executor",
		);
	}
	const baselineCompleted = completedRunMetrics(baselineResults);
	const graphCompleted = completedRunMetrics(graphResults);

	const completed = await db
		.update(graphRetrievalBenchmarkRuns)
		.set({
			status: "completed",
			caseCount: sql<number>`CAST(CASE
				WHEN ${graphRetrievalBenchmarkRuns.id} = ${baselineRun.id}
				THEN ${baselineCompleted.aggregate.caseCount}
				ELSE ${graphCompleted.aggregate.caseCount}
			END AS bigint)`,
			aggregateMetrics: sql<GraphBenchmarkAggregateMetrics>`CASE
				WHEN ${graphRetrievalBenchmarkRuns.id} = ${baselineRun.id}
				THEN ${jsonParameter(db, baselineCompleted.aggregate)}
				ELSE ${jsonParameter(db, graphCompleted.aggregate)}
			END`,
			totalInputTokens: sql<number>`CAST(CASE
				WHEN ${graphRetrievalBenchmarkRuns.id} = ${baselineRun.id}
				THEN ${baselineCompleted.totalInputTokens}
				ELSE ${graphCompleted.totalInputTokens}
			END AS bigint)`,
			totalOutputTokens: sql<number>`CAST(CASE
				WHEN ${graphRetrievalBenchmarkRuns.id} = ${baselineRun.id}
				THEN ${baselineCompleted.totalOutputTokens}
				ELSE ${graphCompleted.totalOutputTokens}
			END AS bigint)`,
			totalLatencyMs: sql<number>`CAST(CASE
				WHEN ${graphRetrievalBenchmarkRuns.id} = ${baselineRun.id}
				THEN ${baselineCompleted.totalLatencyMs}
				ELSE ${graphCompleted.totalLatencyMs}
			END AS bigint)`,
			totalCostUsd: sql<number>`CAST(CASE
				WHEN ${graphRetrievalBenchmarkRuns.id} = ${baselineRun.id}
				THEN ${baselineCompleted.totalCostUsd}
				ELSE ${graphCompleted.totalCostUsd}
			END AS double precision)`,
			eligible: true,
			completedAt: input.completedAt,
		})
		.where(
			and(
				eq(graphRetrievalBenchmarkRuns.organizationId, input.organizationId),
				eq(graphRetrievalBenchmarkRuns.pairedRunKey, input.pairedRunKey),
				eq(graphRetrievalBenchmarkRuns.status, "running"),
				inArray(graphRetrievalBenchmarkRuns.id, [baselineRun.id, graphRun.id]),
				sql`(
					SELECT COUNT(*)
					FROM graph_retrieval_benchmark_runs AS pair_guard
					WHERE pair_guard.organization_id = ${input.organizationId}
						AND pair_guard.paired_run_key = ${input.pairedRunKey}
						AND pair_guard.status = 'running'
						AND (
							(pair_guard.id = ${baselineRun.id} AND pair_guard.variant = 'baseline')
							OR (pair_guard.id = ${graphRun.id} AND pair_guard.variant = 'graph')
						)
				) = 2`,
			),
		)
		.returning();
	const completedBaseline = completed.find(
		(run) => run.id === baselineRun.id && run.eligible,
	);
	const completedGraph = completed.find(
		(run) => run.id === graphRun.id && run.eligible,
	);
	if (!completedBaseline || !completedGraph || completed.length !== 2) {
		throw new GraphRetrievalBenchmarkError(
			"run_conflict",
			"Benchmark pair changed concurrently before atomic completion",
		);
	}
	return {
		baselineRun: completedBaseline,
		graphRun: completedGraph,
	};
}

export async function getGraphRetrievalBenchmarkRun(
	db: DbClient,
	input: { organizationId: string; runId: string },
): Promise<GraphRetrievalBenchmarkRun | null> {
	const graphRetrievalBenchmarkRuns = coreTable(
		db,
		schemaGraphRetrievalBenchmarkRuns,
	);
	const [row] = await db
		.select()
		.from(graphRetrievalBenchmarkRuns)
		.where(
			and(
				eq(graphRetrievalBenchmarkRuns.organizationId, input.organizationId),
				eq(graphRetrievalBenchmarkRuns.id, input.runId),
			),
		)
		.limit(1);
	return row ?? null;
}
