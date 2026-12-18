import type {
	GraphBenchmarkAggregateMetrics,
	GraphBenchmarkCaseMetrics,
} from "../../schema/graph-retrieval-benchmarks";

export interface PersistableScoredCase {
	caseId: string;
	metrics: GraphBenchmarkCaseMetrics;
	passed: boolean;
	inputTokens: number;
	outputTokens: number;
	latencyMs: number;
	costUsd: number;
}

function mean(values: number[]): number {
	return values.length === 0
		? 0
		: values.reduce((sum, value) => sum + value, 0) / values.length;
}

function p95(values: number[]): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((left, right) => left - right);
	return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? 0;
}

export function aggregateGraphRetrievalCases(
	results: PersistableScoredCase[],
): GraphBenchmarkAggregateMetrics {
	const metric = (key: keyof GraphBenchmarkCaseMetrics) =>
		mean(results.map((result) => result.metrics[key]));
	return {
		caseCount: results.length,
		passedCaseCount: results.filter((result) => result.passed).length,
		factRecall: metric("factRecall"),
		factPrecision: metric("factPrecision"),
		edgeRecall: metric("edgeRecall"),
		edgePrecision: metric("edgePrecision"),
		pathValidity: metric("pathValidity"),
		expectedPathCoverage: metric("expectedPathCoverage"),
		temporalAccuracy: metric("temporalAccuracy"),
		forbiddenFactRate: metric("forbiddenFactRate"),
		citationRecall: metric("citationRecall"),
		citationPrecision: metric("citationPrecision"),
		unsupportedInferenceRate: metric("unsupportedInferenceRate"),
		answerScore: metric("answerScore"),
		p95LatencyMs: p95(results.map((result) => result.latencyMs)),
		meanLatencyMs: mean(results.map((result) => result.latencyMs)),
		meanInputTokens: mean(results.map((result) => result.inputTokens)),
		meanOutputTokens: mean(results.map((result) => result.outputTokens)),
		meanCostUsd: mean(results.map((result) => result.costUsd)),
	};
}

export interface PairedGraphRetrievalMetrics {
	pairedCaseCount: number;
	answerScoreLift: number;
	factRecallLift: number;
	factPrecisionLift: number;
	edgeRecallLift: number;
	pathValidityLift: number;
	expectedPathCoverageLift: number;
	temporalAccuracyLift: number;
	unsupportedInferenceRateDelta: number;
	forbiddenFactRateDelta: number;
	p95LatencyMsDelta: number;
	meanTokenDelta: number;
	meanCostUsdDelta: number;
}

export function comparePairedGraphRetrievalCases(input: {
	baseline: PersistableScoredCase[];
	graph: PersistableScoredCase[];
}): {
	baseline: GraphBenchmarkAggregateMetrics;
	graph: GraphBenchmarkAggregateMetrics;
	paired: PairedGraphRetrievalMetrics;
	missingBaselineCaseIds: string[];
	missingGraphCaseIds: string[];
} {
	const baselineByCase = new Map(
		input.baseline.map((result) => [result.caseId, result]),
	);
	const graphByCase = new Map(
		input.graph.map((result) => [result.caseId, result]),
	);
	const pairedCaseIds = [...baselineByCase.keys()].filter((id) =>
		graphByCase.has(id),
	);
	const pairedBaseline = pairedCaseIds.map(
		(id) => baselineByCase.get(id) as PersistableScoredCase,
	);
	const pairedGraph = pairedCaseIds.map(
		(id) => graphByCase.get(id) as PersistableScoredCase,
	);
	const baseline = aggregateGraphRetrievalCases(pairedBaseline);
	const graph = aggregateGraphRetrievalCases(pairedGraph);
	return {
		baseline,
		graph,
		paired: {
			pairedCaseCount: pairedCaseIds.length,
			answerScoreLift: graph.answerScore - baseline.answerScore,
			factRecallLift: graph.factRecall - baseline.factRecall,
			factPrecisionLift: graph.factPrecision - baseline.factPrecision,
			edgeRecallLift: graph.edgeRecall - baseline.edgeRecall,
			pathValidityLift: graph.pathValidity - baseline.pathValidity,
			expectedPathCoverageLift:
				graph.expectedPathCoverage - baseline.expectedPathCoverage,
			temporalAccuracyLift: graph.temporalAccuracy - baseline.temporalAccuracy,
			unsupportedInferenceRateDelta:
				graph.unsupportedInferenceRate - baseline.unsupportedInferenceRate,
			forbiddenFactRateDelta:
				graph.forbiddenFactRate - baseline.forbiddenFactRate,
			p95LatencyMsDelta: graph.p95LatencyMs - baseline.p95LatencyMs,
			meanTokenDelta:
				graph.meanInputTokens +
				graph.meanOutputTokens -
				baseline.meanInputTokens -
				baseline.meanOutputTokens,
			meanCostUsdDelta: graph.meanCostUsd - baseline.meanCostUsd,
		},
		missingBaselineCaseIds: [...graphByCase.keys()].filter(
			(id) => !baselineByCase.has(id),
		),
		missingGraphCaseIds: [...baselineByCase.keys()].filter(
			(id) => !graphByCase.has(id),
		),
	};
}
