import type { GraphBenchmarkGraduationGates } from "../../schema/graph-retrieval-benchmarks";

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

export const DEFAULT_GRAPH_RETRIEVAL_GRADUATION_POLICY: GraphRetrievalGraduationPolicy =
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
export const RETRIEVAL_ONLY_GRAPH_RETRIEVAL_GRADUATION_POLICY: GraphRetrievalGraduationPolicy =
	{
		...DEFAULT_GRAPH_RETRIEVAL_GRADUATION_POLICY,
		mode: "retrieval_only",
		minAnswerScoreLift: 0,
		// Graph expansion does more work than a single anchor lookup; cap the
		// measured penalty at 5x while retaining a 500ms interactive p95 ceiling.
		maxP95LatencyRatio: 5,
	};

export function finite(value: number): boolean {
	return Number.isFinite(value);
}

export function boundedRatio(
	candidate: number,
	baseline: number,
): number | null {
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
