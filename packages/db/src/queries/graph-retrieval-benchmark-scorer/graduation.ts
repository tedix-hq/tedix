import type {
	GraphBenchmarkAggregateMetrics,
	GraphBenchmarkGraduationGates,
	GraphBenchmarkProjectionSnapshot,
} from "../../schema/graph-retrieval-benchmarks";
import type { PairedGraphRetrievalMetrics } from "./metrics";
import {
	matchesCertifiedGraphBenchmarkProjectionSnapshot,
	projectionIdentity,
} from "./projection";

export type GraphRetrievalGraduationMode = "answer_quality" | "retrieval_only";

export interface GraphRetrievalGraduationPolicy {
	mode: GraphRetrievalGraduationMode;
	minPairedCases: number;
	minAnswerScoreLift: number;
	minExpectedPathCoverageLift: number;
	minGraphExpectedPathCoverage: number;
	minGraphFactPrecision: number;
	minGraphEdgePrecision: number;
	minGraphPathValidity: number;
	minGraphTemporalAccuracy: number;
	maxGraphUnsupportedInferenceRate: number;
	maxGraphForbiddenFactRate: number;
	maxFactPrecisionRegression: number;
	maxP95LatencyRatio: number;
	minBaselineP95LatencyMsForRatio: number;
	maxRetrievalGraphP95LatencyMs: number;
	maxMeanTokenRatio: number;
	maxMeanCostRatio: number;
}

const DEFAULT_GRAPH_RETRIEVAL_GRADUATION_POLICY: GraphRetrievalGraduationPolicy =
	{
		mode: "answer_quality",
		minPairedCases: 20,
		minAnswerScoreLift: 0.02,
		minExpectedPathCoverageLift: 0,
		minGraphExpectedPathCoverage: 1,
		minGraphFactPrecision: 1,
		minGraphEdgePrecision: 1,
		minGraphPathValidity: 1,
		minGraphTemporalAccuracy: 1,
		maxGraphUnsupportedInferenceRate: 0,
		maxGraphForbiddenFactRate: 0,
		maxFactPrecisionRegression: 0.01,
		maxP95LatencyRatio: 1.25,
		minBaselineP95LatencyMsForRatio: 5,
		maxRetrievalGraphP95LatencyMs: 500,
		maxMeanTokenRatio: 1.15,
		maxMeanCostRatio: 1.15,
	};

/**
 * Retrieval-only graduation deliberately excludes answer, token, and model-cost
 * gates. It still requires exact graph grounding and uses a measured baseline
 * latency ratio once that baseline is large enough to be stable. Sub-5ms
 * baselines are rounded/noisy at ledger precision, so they use a bounded
 * absolute graph latency instead.
 */
const RETRIEVAL_ONLY_GRAPH_RETRIEVAL_GRADUATION_POLICY: GraphRetrievalGraduationPolicy =
	{
		...DEFAULT_GRAPH_RETRIEVAL_GRADUATION_POLICY,
		mode: "retrieval_only",
		minAnswerScoreLift: 0,
		// Graph expansion does more work than a single anchor lookup; cap the
		// measured penalty at 5x while retaining a 500ms interactive p95 ceiling.
		maxP95LatencyRatio: 5,
	};

function finite(value: number): boolean {
	return Number.isFinite(value);
}

function boundedRatio(candidate: number, baseline: number): number | null {
	if (
		!finite(candidate) ||
		!finite(baseline) ||
		candidate < 0 ||
		baseline < 0
	) {
		return null;
	}
	if (baseline === 0) return candidate === 0 ? 1 : null;
	return candidate / baseline;
}

export interface GraphRetrievalGraduationResult {
	passed: boolean;
	gates: GraphBenchmarkGraduationGates;
	reasons: string[];
	pairedMetrics: Record<string, number>;
}

/**
 * Fail-closed graduation. Missing snapshots, mismatched pairing, incomplete
 * runs, non-finite metrics, and zero-denominator regressions all fail rather
 * than being silently interpreted as green.
 */
export function evaluateGraphRetrievalGraduation(input: {
	suite: {
		status: "draft" | "locked" | "retired";
		split: "validation" | "locked_test" | "canary";
		caseCount: number;
	};
	pairIntegrity: {
		sameSuiteChecksum: boolean;
		sameModel: boolean;
		sameRetrievalPolicy: boolean;
		sameSeed: boolean;
		baselineCompleted: boolean;
		graphCompleted: boolean;
		baselineEligible: boolean;
		graphEligible: boolean;
		sameProjectionSnapshot: boolean;
		noMissingCases: boolean;
	};
	projection: GraphBenchmarkProjectionSnapshot | null;
	currentProjection: GraphBenchmarkProjectionSnapshot | null;
	baseline: GraphBenchmarkAggregateMetrics | null;
	graph: GraphBenchmarkAggregateMetrics | null;
	paired: PairedGraphRetrievalMetrics | null;
	mode?: GraphRetrievalGraduationMode;
	policy?: Partial<Omit<GraphRetrievalGraduationPolicy, "mode">>;
}): GraphRetrievalGraduationResult {
	const mode = input.mode ?? DEFAULT_GRAPH_RETRIEVAL_GRADUATION_POLICY.mode;
	const basePolicy =
		mode === "retrieval_only"
			? RETRIEVAL_ONLY_GRAPH_RETRIEVAL_GRADUATION_POLICY
			: DEFAULT_GRAPH_RETRIEVAL_GRADUATION_POLICY;
	const policy = {
		...basePolicy,
		...input.policy,
		mode,
	};
	const gates: GraphBenchmarkGraduationGates = {};
	const gate = (
		name: string,
		passed: boolean,
		actual: number | string | boolean | null,
		required: number | string | boolean,
	) => {
		gates[name] = { passed, actual, required };
	};

	gate("graduation_mode", true, mode, mode);
	gate(
		"locked_suite",
		input.suite.status === "locked",
		input.suite.status,
		"locked",
	);
	gate(
		"protected_split",
		input.suite.split === "locked_test" || input.suite.split === "canary",
		input.suite.split,
		"locked_test_or_canary",
	);
	for (const [name, value] of Object.entries(input.pairIntegrity)) {
		gate(`pair_${name}`, value, value, true);
	}
	gate(
		"projection_configured",
		input.projection?.configured === true,
		input.projection?.configured ?? null,
		true,
	);
	gate(
		"projection_healthy",
		input.projection?.healthy === true,
		input.projection?.healthy ?? null,
		true,
	);
	gate(
		"projection_passes_gate",
		input.projection?.passesGate === true,
		input.projection?.passesGate ?? null,
		true,
	);
	gate(
		"current_projection_passes_gate",
		input.currentProjection?.passesGate === true,
		input.currentProjection?.passesGate ?? null,
		true,
	);
	gate(
		"projection_snapshot_current",
		matchesCertifiedGraphBenchmarkProjectionSnapshot(
			input.projection,
			input.currentProjection,
		),
		projectionIdentity(input.currentProjection),
		projectionIdentity(input.projection) ?? "certified_projection_identity",
	);

	const baseline = input.baseline;
	const graph = input.graph;
	const paired = input.paired;
	const pairedCases = paired?.pairedCaseCount ?? 0;
	gate(
		"minimum_paired_cases",
		pairedCases >= policy.minPairedCases &&
			pairedCases === input.suite.caseCount,
		pairedCases,
		Math.max(policy.minPairedCases, input.suite.caseCount),
	);
	if (mode === "retrieval_only") {
		gate(
			"graph_all_cases_passed",
			graph !== null &&
				graph.caseCount === pairedCases &&
				graph.passedCaseCount === pairedCases,
			graph ? `${graph.passedCaseCount}/${graph.caseCount}` : null,
			`${pairedCases}/${pairedCases}`,
		);
	}

	const validAggregate =
		baseline !== null &&
		graph !== null &&
		paired !== null &&
		Object.values(baseline).every(
			(value) => typeof value !== "number" || finite(value),
		) &&
		Object.values(graph).every(
			(value) => typeof value !== "number" || finite(value),
		) &&
		Object.values(paired).every(
			(value) => typeof value !== "number" || finite(value),
		);
	gate("finite_complete_metrics", validAggregate, validAggregate, true);

	const answerLift = paired?.answerScoreLift ?? Number.NaN;
	const pathLift = paired?.expectedPathCoverageLift ?? Number.NaN;
	const factPrecisionRegression =
		baseline && graph
			? baseline.factPrecision - graph.factPrecision
			: Number.NaN;
	if (mode === "answer_quality") {
		gate(
			"answer_score_lift",
			finite(answerLift) && answerLift >= policy.minAnswerScoreLift,
			finite(answerLift) ? answerLift : null,
			policy.minAnswerScoreLift,
		);
	}
	gate(
		"expected_path_coverage_lift",
		finite(pathLift) && pathLift >= policy.minExpectedPathCoverageLift,
		finite(pathLift) ? pathLift : null,
		policy.minExpectedPathCoverageLift,
	);
	gate(
		"graph_expected_path_coverage",
		graph !== null &&
			finite(graph.expectedPathCoverage) &&
			graph.expectedPathCoverage >= policy.minGraphExpectedPathCoverage,
		graph?.expectedPathCoverage ?? null,
		policy.minGraphExpectedPathCoverage,
	);
	gate(
		"graph_fact_precision",
		graph !== null &&
			finite(graph.factPrecision) &&
			graph.factPrecision >= policy.minGraphFactPrecision,
		graph?.factPrecision ?? null,
		policy.minGraphFactPrecision,
	);
	gate(
		"graph_edge_precision",
		graph !== null &&
			finite(graph.edgePrecision) &&
			graph.edgePrecision >= policy.minGraphEdgePrecision,
		graph?.edgePrecision ?? null,
		policy.minGraphEdgePrecision,
	);
	gate(
		"graph_path_validity",
		graph !== null &&
			finite(graph.pathValidity) &&
			graph.pathValidity >= policy.minGraphPathValidity,
		graph?.pathValidity ?? null,
		policy.minGraphPathValidity,
	);
	gate(
		"graph_temporal_accuracy",
		graph !== null &&
			finite(graph.temporalAccuracy) &&
			graph.temporalAccuracy >= policy.minGraphTemporalAccuracy,
		graph?.temporalAccuracy ?? null,
		policy.minGraphTemporalAccuracy,
	);
	gate(
		"unsupported_inference",
		graph !== null &&
			finite(graph.unsupportedInferenceRate) &&
			graph.unsupportedInferenceRate <= policy.maxGraphUnsupportedInferenceRate,
		graph?.unsupportedInferenceRate ?? null,
		policy.maxGraphUnsupportedInferenceRate,
	);
	gate(
		"forbidden_fact_rate",
		graph !== null &&
			finite(graph.forbiddenFactRate) &&
			graph.forbiddenFactRate <= policy.maxGraphForbiddenFactRate,
		graph?.forbiddenFactRate ?? null,
		policy.maxGraphForbiddenFactRate,
	);
	gate(
		"fact_precision_regression",
		finite(factPrecisionRegression) &&
			factPrecisionRegression <= policy.maxFactPrecisionRegression,
		finite(factPrecisionRegression) ? factPrecisionRegression : null,
		policy.maxFactPrecisionRegression,
	);

	const latencyRatio =
		baseline && graph
			? boundedRatio(graph.p95LatencyMs, baseline.p95LatencyMs)
			: null;
	const tokenRatio =
		baseline && graph
			? boundedRatio(
					graph.meanInputTokens + graph.meanOutputTokens,
					baseline.meanInputTokens + baseline.meanOutputTokens,
				)
			: null;
	const costRatio =
		baseline && graph
			? boundedRatio(graph.meanCostUsd, baseline.meanCostUsd)
			: null;
	const measuredBaselineLatency =
		baseline !== null &&
		finite(baseline.p95LatencyMs) &&
		baseline.p95LatencyMs >= policy.minBaselineP95LatencyMsForRatio;
	const latencyActual = measuredBaselineLatency
		? latencyRatio
		: (graph?.p95LatencyMs ?? null);
	const latencyRequired = measuredBaselineLatency
		? policy.maxP95LatencyRatio
		: policy.maxRetrievalGraphP95LatencyMs;
	gate(
		"p95_latency_budget",
		mode === "retrieval_only"
			? latencyActual !== null &&
					finite(latencyActual) &&
					latencyActual <= latencyRequired
			: latencyRatio !== null && latencyRatio <= policy.maxP95LatencyRatio,
		mode === "retrieval_only" ? latencyActual : latencyRatio,
		mode === "retrieval_only" ? latencyRequired : policy.maxP95LatencyRatio,
	);
	if (mode === "retrieval_only") {
		gate(
			"retrieval_latency_basis",
			true,
			measuredBaselineLatency
				? "measured_baseline_ratio"
				: "absolute_graph_latency_ms",
			measuredBaselineLatency
				? "measured_baseline_ratio"
				: "absolute_graph_latency_ms",
		);
	} else {
		gate(
			"mean_token_budget",
			tokenRatio !== null && tokenRatio <= policy.maxMeanTokenRatio,
			tokenRatio,
			policy.maxMeanTokenRatio,
		);
		gate(
			"mean_cost_budget",
			costRatio !== null && costRatio <= policy.maxMeanCostRatio,
			costRatio,
			policy.maxMeanCostRatio,
		);
	}

	const reasons = Object.entries(gates)
		.filter(([, value]) => !value.passed)
		.map(
			([name, value]) =>
				`${name}: actual=${String(value.actual)} required=${String(value.required)}`,
		);
	return {
		passed: reasons.length === 0,
		gates,
		reasons,
		pairedMetrics: paired
			? Object.fromEntries(
					Object.entries(paired).filter(
						(entry): entry is [string, number] => typeof entry[1] === "number",
					),
				)
			: {},
	};
}
