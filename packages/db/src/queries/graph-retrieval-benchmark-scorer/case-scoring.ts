import type {
	GraphBenchmarkCaseMetrics,
	GraphBenchmarkClaimSupport,
	GraphBenchmarkEdge,
	GraphBenchmarkPath,
} from "../../schema/graph-retrieval-benchmarks";
import {
	type CanonicalBenchmarkEdge,
	type CanonicalBenchmarkFact,
	edgeKey,
	isCanonicalFactValidAt,
	pathKey,
	validateCanonicalGraphPath,
} from "./canonical-graph";

export interface GraphRetrievalCaseExpectation {
	organizationId: string;
	validAt: string;
	expectedFactIds: string[];
	expectedEdges: GraphBenchmarkEdge[];
	expectedPaths: GraphBenchmarkPath[];
	forbiddenFactIds: string[];
}

export interface GraphRetrievalCaseObservation {
	retrievedFactIds: string[];
	returnedEdges: GraphBenchmarkEdge[];
	returnedPaths: GraphBenchmarkPath[];
	citedFactIds: string[];
	claimSupport: GraphBenchmarkClaimSupport[];
	answerScore: number;
	inputTokens: number;
	outputTokens: number;
	latencyMs: number;
	costUsd: number;
}

export interface GraphRetrievalCaseThresholds {
	minFactRecall: number;
	minFactPrecision: number;
	minEdgeRecall: number;
	minEdgePrecision: number;
	minPathValidity: number;
	minExpectedPathCoverage: number;
	minTemporalAccuracy: number;
	maxForbiddenFactRate: number;
	maxUnsupportedInferenceRate: number;
	minAnswerScore: number;
}

const DEFAULT_GRAPH_RETRIEVAL_CASE_THRESHOLDS: GraphRetrievalCaseThresholds = {
	minFactRecall: 0.8,
	minFactPrecision: 0.8,
	minEdgeRecall: 0.8,
	minEdgePrecision: 0.8,
	minPathValidity: 1,
	minExpectedPathCoverage: 0.8,
	minTemporalAccuracy: 1,
	maxForbiddenFactRate: 0,
	maxUnsupportedInferenceRate: 0,
	minAnswerScore: 0.8,
};

export const EXACT_RETRIEVAL_ONLY_CASE_THRESHOLDS: GraphRetrievalCaseThresholds =
	{
		minFactRecall: 1,
		minFactPrecision: 1,
		minEdgeRecall: 1,
		minEdgePrecision: 1,
		minPathValidity: 1,
		minExpectedPathCoverage: 1,
		minTemporalAccuracy: 1,
		maxForbiddenFactRate: 0,
		maxUnsupportedInferenceRate: 0,
		minAnswerScore: 0,
	};

export interface ScoredGraphRetrievalCase {
	metrics: GraphBenchmarkCaseMetrics;
	passed: boolean;
	failureReasons: string[];
	invalidPathIndexes: number[];
}

function clampUnit(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.max(0, Math.min(1, value));
}

function unique(values: string[]): string[] {
	return [...new Set(values)];
}

function ratio(
	numerator: number,
	denominator: number,
	emptyValue: number,
): number {
	return denominator === 0 ? emptyValue : numerator / denominator;
}

function recall(expected: Set<string>, observed: Set<string>): number {
	let found = 0;
	for (const id of expected) if (observed.has(id)) found++;
	return ratio(found, expected.size, 1);
}

function precision(expected: Set<string>, observed: Set<string>): number {
	let correct = 0;
	for (const id of observed) if (expected.has(id)) correct++;
	return ratio(correct, observed.size, 1);
}

export function scoreGraphRetrievalCase(input: {
	expectation: GraphRetrievalCaseExpectation;
	observation: GraphRetrievalCaseObservation;
	canonicalFacts: CanonicalBenchmarkFact[];
	canonicalEdges: CanonicalBenchmarkEdge[];
	thresholds?: Partial<GraphRetrievalCaseThresholds>;
}): ScoredGraphRetrievalCase {
	const thresholds = {
		...DEFAULT_GRAPH_RETRIEVAL_CASE_THRESHOLDS,
		...input.thresholds,
	};
	const expectedFacts = new Set(unique(input.expectation.expectedFactIds));
	const retrievedFacts = new Set(unique(input.observation.retrievedFactIds));
	const expectedEdges = new Set(input.expectation.expectedEdges.map(edgeKey));
	const returnedEdges = new Set(input.observation.returnedEdges.map(edgeKey));
	const forbidden = new Set(unique(input.expectation.forbiddenFactIds));
	const cited = new Set(unique(input.observation.citedFactIds));
	const factsById = new Map(
		input.canonicalFacts.map((fact) => [fact.id, fact]),
	);
	const canonicalEdgeKeys = new Set(
		input.canonicalEdges
			.filter(
				(edge) => edge.organizationId === input.expectation.organizationId,
			)
			.map(edgeKey),
	);

	const validRetrieved = [...retrievedFacts].filter((id) => {
		const fact = factsById.get(id);
		return (
			fact !== undefined &&
			isCanonicalFactValidAt(
				fact,
				input.expectation.organizationId,
				input.expectation.validAt,
			)
		);
	});
	const forbiddenRetrieved = [...retrievedFacts].filter((id) =>
		forbidden.has(id),
	);
	const invalidPathIndexes: number[] = [];
	const validReturnedPathKeys = new Set<string>();
	input.observation.returnedPaths.forEach((path, index) => {
		if (
			validateCanonicalGraphPath(path, {
				organizationId: input.expectation.organizationId,
				validAt: input.expectation.validAt,
				factsById,
				canonicalEdgeKeys,
			})
		) {
			validReturnedPathKeys.add(pathKey(path));
		} else {
			invalidPathIndexes.push(index);
		}
	});
	const expectedPathKeys = new Set(
		input.expectation.expectedPaths.map(pathKey),
	);
	let coveredExpectedPaths = 0;
	for (const expectedPath of expectedPathKeys) {
		if (validReturnedPathKeys.has(expectedPath)) coveredExpectedPaths++;
	}
	const supportedClaims = input.observation.claimSupport.filter((claim) =>
		unique(claim.citedFactIds).some((factId) => {
			const fact = factsById.get(factId);
			return (
				cited.has(factId) &&
				retrievedFacts.has(factId) &&
				!forbidden.has(factId) &&
				fact !== undefined &&
				isCanonicalFactValidAt(
					fact,
					input.expectation.organizationId,
					input.expectation.validAt,
				)
			);
		}),
	).length;

	const metrics: GraphBenchmarkCaseMetrics = {
		factRecall: recall(expectedFacts, retrievedFacts),
		factPrecision: precision(expectedFacts, retrievedFacts),
		edgeRecall: recall(expectedEdges, returnedEdges),
		edgePrecision: precision(expectedEdges, returnedEdges),
		pathValidity: ratio(
			input.observation.returnedPaths.length - invalidPathIndexes.length,
			input.observation.returnedPaths.length,
			expectedPathKeys.size === 0 ? 1 : 0,
		),
		expectedPathCoverage: ratio(coveredExpectedPaths, expectedPathKeys.size, 1),
		temporalAccuracy: ratio(validRetrieved.length, retrievedFacts.size, 1),
		forbiddenFactRate: ratio(forbiddenRetrieved.length, retrievedFacts.size, 0),
		citationRecall: recall(expectedFacts, cited),
		citationPrecision: precision(expectedFacts, cited),
		unsupportedInferenceRate: ratio(
			input.observation.claimSupport.length - supportedClaims,
			input.observation.claimSupport.length,
			0,
		),
		answerScore: clampUnit(input.observation.answerScore),
	};

	const failureReasons: string[] = [];
	const minimums: Array<[keyof GraphBenchmarkCaseMetrics, number, string]> = [
		["factRecall", thresholds.minFactRecall, "fact recall"],
		["factPrecision", thresholds.minFactPrecision, "fact precision"],
		["edgeRecall", thresholds.minEdgeRecall, "edge recall"],
		["edgePrecision", thresholds.minEdgePrecision, "edge precision"],
		["pathValidity", thresholds.minPathValidity, "path validity"],
		[
			"expectedPathCoverage",
			thresholds.minExpectedPathCoverage,
			"expected path coverage",
		],
		["temporalAccuracy", thresholds.minTemporalAccuracy, "temporal accuracy"],
		["answerScore", thresholds.minAnswerScore, "answer score"],
	];
	for (const [metric, minimum, label] of minimums) {
		if (metrics[metric] < minimum) {
			failureReasons.push(`${label} ${metrics[metric]} < ${minimum}`);
		}
	}
	if (metrics.forbiddenFactRate > thresholds.maxForbiddenFactRate) {
		failureReasons.push(
			`forbidden fact rate ${metrics.forbiddenFactRate} > ${thresholds.maxForbiddenFactRate}`,
		);
	}
	if (
		metrics.unsupportedInferenceRate > thresholds.maxUnsupportedInferenceRate
	) {
		failureReasons.push(
			`unsupported inference rate ${metrics.unsupportedInferenceRate} > ${thresholds.maxUnsupportedInferenceRate}`,
		);
	}
	return {
		metrics,
		passed: failureReasons.length === 0,
		failureReasons,
		invalidPathIndexes,
	};
}
