import {
	ELIGIBLE_BUILTIN_GRAPH_RETRIEVAL_IDENTITY,
	type GraphRetrievalBenchmarkResult,
	type GraphRetrievalBenchmarkRun,
} from "../schema/graph-retrieval-benchmarks";
import { aggregateGraphRetrievalCases } from "./graph-retrieval-benchmark-scorer/metrics";

export function runMatchesEligibleHarness(
	run: GraphRetrievalBenchmarkRun,
): boolean {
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

export function completedRunMetrics(results: GraphRetrievalBenchmarkResult[]) {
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
