/// <reference path="../../worker-configuration.d.ts" />

import type { DbClient } from "@tedix/db/client";
import { recordGraphRetrievalBenchmarkResult } from "@tedix/db/queries/benchmark-results";
import {
	EXACT_RETRIEVAL_ONLY_CASE_THRESHOLDS,
	scoreGraphRetrievalCase,
} from "@tedix/db/queries/graph-retrieval-benchmark-scorer/case-scoring";
import { getGraphRetrievalBenchmarkRun } from "@tedix/db/queries/graph-retrieval-benchmarks";
import {
	evaluateStoredGraphRetrievalGraduation,
	recordGraphRetrievalGraduationEvaluation,
} from "@tedix/db/queries/graph-retrieval-graduation";
import {
	getGraphRetrievalBenchmarkCaseById,
	listCanonicalBenchmarkEdges,
	listCanonicalBenchmarkFacts,
} from "@tedix/db/queries/graph-retrieval-runtime";
import type {
	GraphBenchmarkEdge,
	GraphRetrievalBenchmarkCase,
} from "@tedix/db/schema/graph-retrieval-benchmarks";
import { GraphRetrievalBenchmarkServiceError } from "./graph-retrieval-benchmark-errors";
import {
	deterministicBenchmarkUuid,
	GRAPH_RETRIEVAL_GRADUATION_MODE,
	type RetrievalOnlyObservation,
} from "./graph-retrieval-benchmark-harness";
import { requireCertifiedGraphBenchmarkProjection } from "./graph-retrieval-benchmark-projection";

const GRAPH_RETRIEVAL_GRADUATION_EVALUATOR_VERSION =
	"graph-retrieval-graduation-v2";

async function getCase(
	db: DbClient,
	organizationId: string,
	caseId: string,
): Promise<GraphRetrievalBenchmarkCase | null> {
	return getGraphRetrievalBenchmarkCaseById(db, { organizationId, caseId });
}

function unique(values: string[]): string[] {
	return [...new Set(values)];
}

function observationFactIds(
	benchmarkCase: GraphRetrievalBenchmarkCase,
	observation: RetrievalOnlyObservation,
): string[] {
	return unique([
		...benchmarkCase.expectedFactIds,
		...benchmarkCase.forbiddenFactIds,
		...benchmarkCase.expectedEdges.flatMap((edge) => [
			edge.sourceFactId,
			edge.targetFactId,
		]),
		...benchmarkCase.expectedPaths.flatMap((path) => path.factIds),
		...observation.retrievedFactIds,
		...observation.returnedEdges.flatMap((edge) => [
			edge.sourceFactId,
			edge.targetFactId,
		]),
		...observation.returnedPaths.flatMap((path) => path.factIds),
	]);
}

export async function readCanonicalFacts(
	db: DbClient,
	organizationId: string,
	factIds: string[],
) {
	const rows = [];
	for (let index = 0; index < factIds.length; index += 80) {
		rows.push(
			...(await listCanonicalBenchmarkFacts(db, {
				organizationId,
				factIds: factIds.slice(index, index + 80),
			})),
		);
	}
	return rows;
}

async function readCanonicalEdges(
	db: DbClient,
	organizationId: string,
	edges: GraphBenchmarkEdge[],
	canonicalFactIds: ReadonlySet<string>,
) {
	const sourceIds = unique(edges.map((edge) => edge.sourceFactId));
	const wanted = new Set(
		edges.map(
			(edge) =>
				`${edge.sourceFactId}\u001f${edge.relationType}\u001f${edge.targetFactId}`,
		),
	);
	const rows: Array<{
		sourceFactId: string;
		targetFactId: string;
		relationType: string;
	}> = [];
	for (let index = 0; index < sourceIds.length; index += 80) {
		rows.push(
			...(await listCanonicalBenchmarkEdges(db, {
				organizationId,
				sourceFactIds: sourceIds.slice(index, index + 80),
			})),
		);
	}
	return rows
		.filter(
			(edge) =>
				canonicalFactIds.has(edge.sourceFactId) &&
				canonicalFactIds.has(edge.targetFactId) &&
				wanted.has(
					`${edge.sourceFactId}\u001f${edge.relationType}\u001f${edge.targetFactId}`,
				),
		)
		.map((edge) => ({ ...edge, organizationId }));
}

export async function scoreAndRecordRetrievalOnlyObservation(
	db: DbClient,
	env: CloudflareEnv,
	input: {
		organizationId: string;
		runId: string;
		caseId: string;
		observationId: string;
		origin: "manual" | "builtin";
		observation: RetrievalOnlyObservation;
		latencyMs?: number;
		traceArtifactUri?: string;
		now: string;
	},
) {
	const [run, benchmarkCase] = await Promise.all([
		getGraphRetrievalBenchmarkRun(db, {
			organizationId: input.organizationId,
			runId: input.runId,
		}),
		getCase(db, input.organizationId, input.caseId),
	]);
	if (!run || !benchmarkCase) {
		throw new GraphRetrievalBenchmarkServiceError(
			"not_found",
			"Benchmark run or case was not found",
		);
	}
	if (run.status !== "running" || benchmarkCase.suiteId !== run.suiteId) {
		throw new GraphRetrievalBenchmarkServiceError(
			"invalid_case",
			"Observation must target a running run and a case from the same suite",
		);
	}
	if (run.variant === "graph") {
		await requireCertifiedGraphBenchmarkProjection(
			db,
			env,
			input.organizationId,
		);
	}
	const factIds = observationFactIds(benchmarkCase, input.observation);
	const canonicalFacts = await readCanonicalFacts(
		db,
		input.organizationId,
		factIds,
	);
	const canonicalFactIds = new Set(canonicalFacts.map((fact) => fact.id));
	const canonicalEdges = await readCanonicalEdges(
		db,
		input.organizationId,
		[
			...benchmarkCase.expectedEdges,
			...benchmarkCase.expectedPaths.flatMap((path) => path.edges),
			...input.observation.returnedEdges,
			...input.observation.returnedPaths.flatMap((path) => path.edges),
		],
		canonicalFactIds,
	);
	const scored = scoreGraphRetrievalCase({
		expectation: {
			organizationId: input.organizationId,
			validAt: benchmarkCase.validAt,
			expectedFactIds: benchmarkCase.expectedFactIds,
			expectedEdges: benchmarkCase.expectedEdges,
			expectedPaths: benchmarkCase.expectedPaths,
			forbiddenFactIds: benchmarkCase.forbiddenFactIds,
		},
		observation: {
			...input.observation,
			citedFactIds: [],
			claimSupport: [],
			answerScore: 0,
			inputTokens: 0,
			outputTokens: 0,
			latencyMs: Math.max(0, Math.round(input.latencyMs ?? 0)),
			costUsd: 0,
		},
		canonicalFacts,
		canonicalEdges,
		thresholds: EXACT_RETRIEVAL_ONLY_CASE_THRESHOLDS,
	});
	const result = await recordGraphRetrievalBenchmarkResult(db, {
		id: input.observationId,
		organizationId: input.organizationId,
		runId: input.runId,
		caseId: input.caseId,
		origin: input.origin,
		retrievedFactIds: input.observation.retrievedFactIds,
		returnedEdges: input.observation.returnedEdges,
		returnedPaths: input.observation.returnedPaths,
		answer: null,
		citedFactIds: [],
		claimSupport: [],
		metrics: scored.metrics,
		inputTokens: 0,
		outputTokens: 0,
		latencyMs: Math.max(0, Math.round(input.latencyMs ?? 0)),
		costUsd: 0,
		passed: scored.passed,
		failureReasons: scored.failureReasons,
		traceArtifactUri: input.traceArtifactUri,
		createdAt: input.now,
	});
	return { result, invalidPathIndexes: scored.invalidPathIndexes };
}

export async function evaluateAndRecordGraphBenchmarkGraduation(
	db: DbClient,
	env: CloudflareEnv,
	input: {
		organizationId: string;
		pairedRunKey: string;
		now: string;
	},
) {
	const projectionSnapshot = await requireCertifiedGraphBenchmarkProjection(
		db,
		env,
		input.organizationId,
	);
	const evaluated = await evaluateStoredGraphRetrievalGraduation(db, {
		organizationId: input.organizationId,
		pairedRunKey: input.pairedRunKey,
		mode: GRAPH_RETRIEVAL_GRADUATION_MODE,
		currentProjection: projectionSnapshot,
	});
	return recordGraphRetrievalGraduationEvaluation(db, {
		id: await deterministicBenchmarkUuid({
			pairedRunKey: input.pairedRunKey,
			evaluatorVersion: GRAPH_RETRIEVAL_GRADUATION_EVALUATOR_VERSION,
		}),
		organizationId: input.organizationId,
		suiteId: evaluated.suite.id,
		baselineRunId: evaluated.baselineRun.id,
		graphRunId: evaluated.graphRun.id,
		evaluatorVersion: GRAPH_RETRIEVAL_GRADUATION_EVALUATOR_VERSION,
		result: evaluated.result,
		projectionSnapshot,
		evaluatedAt: input.now,
	});
}
