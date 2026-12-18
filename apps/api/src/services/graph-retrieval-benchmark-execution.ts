/// <reference path="../../worker-configuration.d.ts" />

import type { DbClient } from "@tedix/db/client";
import { startGraphRetrievalBenchmarkRunPair } from "@tedix/db/queries/benchmark-runs";
import {
	getGraphRetrievalBenchmarkSuite,
	isEligiblePathGraphRetrievalBenchmarkCase,
	listGraphRetrievalBenchmarkCases,
} from "@tedix/db/queries/benchmark-suites";
import { matchesCertifiedGraphBenchmarkProjectionSnapshot } from "@tedix/db/queries/graph-retrieval-benchmark-scorer/projection";
import {
	completeEligibleGraphRetrievalBenchmarkRunPair,
	getGraphRetrievalBenchmarkRun,
} from "@tedix/db/queries/graph-retrieval-benchmarks";
import {
	ELIGIBLE_BUILTIN_GRAPH_RETRIEVAL_IDENTITY,
	type GraphBenchmarkProjectionSnapshot,
	type GraphRetrievalBenchmarkCase,
	type GraphRetrievalBenchmarkRun,
} from "@tedix/db/schema/graph-retrieval-benchmarks";
import { getGraphClient } from "../integrations/graph-db/client";
import { GraphRetrievalBenchmarkServiceError } from "./graph-retrieval-benchmark-errors";
import {
	buildAnchorOnlyObservation,
	buildProjectedGraphObservation,
	deterministicBenchmarkUuid,
	GRAPH_RETRIEVAL_HARNESS_MODE,
	GRAPH_RETRIEVAL_MAX_DEPTH,
	GRAPH_RETRIEVAL_MAX_NODES_PER_ANCHOR,
	GRAPH_RETRIEVAL_SEED,
} from "./graph-retrieval-benchmark-harness";
import { requireCertifiedGraphBenchmarkProjection } from "./graph-retrieval-benchmark-projection";
import {
	readCanonicalFacts,
	scoreAndRecordRetrievalOnlyObservation,
} from "./graph-retrieval-benchmark-scoring";

function requireEligiblePathGraphRetrievalBenchmarkCases(
	cases: Array<
		Pick<GraphRetrievalBenchmarkCase, "anchorFactIds" | "expectedPaths">
	>,
	expectedCaseCount: number,
): void {
	if (
		cases.length !== expectedCaseCount ||
		cases.some(
			(benchmarkCase) =>
				!isEligiblePathGraphRetrievalBenchmarkCase(benchmarkCase),
		)
	) {
		throw new GraphRetrievalBenchmarkServiceError(
			"invalid_case",
			"Eligible retrieval execution requires every locked case to have anchors and at least one nontrivial expected path",
		);
	}
}

export async function startGraphBenchmarkPair(
	db: DbClient,
	env: CloudflareEnv,
	input: {
		organizationId: string;
		suiteId: string;
		baselineRunId: string;
		graphRunId: string;
		pairedRunKey: string;
		now: string;
	},
): Promise<{
	projectionSnapshot: GraphBenchmarkProjectionSnapshot;
	baselineRun: GraphRetrievalBenchmarkRun;
	graphRun: GraphRetrievalBenchmarkRun;
}> {
	const suite = await getGraphRetrievalBenchmarkSuite(db, input);
	if (!suite) {
		throw new GraphRetrievalBenchmarkServiceError(
			"not_found",
			"Benchmark suite was not found",
		);
	}
	if (suite.status !== "locked" || !suite.definitionChecksum) {
		throw new GraphRetrievalBenchmarkServiceError(
			"invalid_pair",
			"Paired execution requires an exactly locked suite",
		);
	}
	const cases = await listGraphRetrievalBenchmarkCases(db, {
		organizationId: input.organizationId,
		suiteId: input.suiteId,
		limit: 1000,
	});
	requireEligiblePathGraphRetrievalBenchmarkCases(cases, suite.caseCount);
	const [existingBaselineRun, existingGraphRun] = await Promise.all([
		getGraphRetrievalBenchmarkRun(db, {
			organizationId: input.organizationId,
			runId: input.baselineRunId,
		}),
		getGraphRetrievalBenchmarkRun(db, {
			organizationId: input.organizationId,
			runId: input.graphRunId,
		}),
	]);
	if (existingBaselineRun || existingGraphRun) {
		const existingPair =
			existingBaselineRun && existingGraphRun
				? {
						baselineRun: existingBaselineRun,
						graphRun: existingGraphRun,
					}
				: null;
		if (
			existingPair?.baselineRun.variant !== "baseline" ||
			existingPair.graphRun.variant !== "graph" ||
			existingPair.baselineRun.pairedRunKey !== input.pairedRunKey ||
			existingPair.graphRun.pairedRunKey !== input.pairedRunKey ||
			existingPair.baselineRun.suiteId !== suite.id ||
			existingPair.graphRun.suiteId !== suite.id ||
			existingPair.baselineRun.suiteChecksum !== suite.definitionChecksum ||
			existingPair.graphRun.suiteChecksum !== suite.definitionChecksum ||
			existingPair.baselineRun.seed !== GRAPH_RETRIEVAL_SEED ||
			existingPair.graphRun.seed !== GRAPH_RETRIEVAL_SEED ||
			!pairUsesBuiltinRetrievalHarness(existingPair) ||
			!matchesCertifiedGraphBenchmarkProjectionSnapshot(
				existingPair.baselineRun.projectionSnapshot,
				existingPair.graphRun.projectionSnapshot,
			)
		) {
			throw new GraphRetrievalBenchmarkServiceError(
				"invalid_pair",
				"Existing client run IDs do not identify this exact built-in pair",
			);
		}
		return {
			projectionSnapshot: existingPair.graphRun.projectionSnapshot,
			...existingPair,
		};
	}
	const projectionSnapshot = await requireCertifiedGraphBenchmarkProjection(
		db,
		env,
		input.organizationId,
	);
	const common = {
		organizationId: input.organizationId,
		suiteId: input.suiteId,
		suiteChecksum: suite.definitionChecksum,
		pairedRunKey: input.pairedRunKey,
		...ELIGIBLE_BUILTIN_GRAPH_RETRIEVAL_IDENTITY,
		projectionSnapshot,
		seed: GRAPH_RETRIEVAL_SEED,
		startedAt: input.now,
	};
	const { baselineRun, graphRun } = await startGraphRetrievalBenchmarkRunPair(
		db,
		{
			baseline: {
				...common,
				id: input.baselineRunId,
				variant: "baseline",
			},
			graph: {
				...common,
				id: input.graphRunId,
				variant: "graph",
			},
		},
	);
	return {
		projectionSnapshot: graphRun.projectionSnapshot,
		baselineRun,
		graphRun,
	};
}

function requirePairProjectionSnapshot(
	pair: {
		baselineRun: GraphRetrievalBenchmarkRun;
		graphRun: GraphRetrievalBenchmarkRun;
	},
	current: GraphBenchmarkProjectionSnapshot,
): void {
	if (
		!matchesCertifiedGraphBenchmarkProjectionSnapshot(
			pair.baselineRun.projectionSnapshot,
			current,
		) ||
		!matchesCertifiedGraphBenchmarkProjectionSnapshot(
			pair.graphRun.projectionSnapshot,
			current,
		)
	) {
		throw new GraphRetrievalBenchmarkServiceError(
			"projection_not_ready",
			"Certified graph projection watermark/epoch no longer matches the immutable benchmark pair snapshot",
		);
	}
}

function pairUsesBuiltinRetrievalHarness(pair: {
	baselineRun: GraphRetrievalBenchmarkRun;
	graphRun: GraphRetrievalBenchmarkRun;
}): boolean {
	return [pair.baselineRun, pair.graphRun].every(
		(run) =>
			run.retrievalPolicyVersion ===
				ELIGIBLE_BUILTIN_GRAPH_RETRIEVAL_IDENTITY.retrievalPolicyVersion &&
			run.harnessVersionId ===
				ELIGIBLE_BUILTIN_GRAPH_RETRIEVAL_IDENTITY.harnessVersionId &&
			run.modelProvider ===
				ELIGIBLE_BUILTIN_GRAPH_RETRIEVAL_IDENTITY.modelProvider &&
			run.modelId === ELIGIBLE_BUILTIN_GRAPH_RETRIEVAL_IDENTITY.modelId &&
			run.modelVersion ===
				ELIGIBLE_BUILTIN_GRAPH_RETRIEVAL_IDENTITY.modelVersion,
	);
}

async function requirePair(
	db: DbClient,
	input: {
		organizationId: string;
		pairedRunKey: string;
		baselineRunId: string;
		graphRunId: string;
	},
): Promise<{
	baselineRun: GraphRetrievalBenchmarkRun;
	graphRun: GraphRetrievalBenchmarkRun;
}> {
	const [baselineRun, graphRun] = await Promise.all([
		getGraphRetrievalBenchmarkRun(db, {
			organizationId: input.organizationId,
			runId: input.baselineRunId,
		}),
		getGraphRetrievalBenchmarkRun(db, {
			organizationId: input.organizationId,
			runId: input.graphRunId,
		}),
	]);
	if (
		!baselineRun ||
		!graphRun ||
		baselineRun.variant !== "baseline" ||
		graphRun.variant !== "graph" ||
		baselineRun.pairedRunKey !== input.pairedRunKey ||
		graphRun.pairedRunKey !== input.pairedRunKey ||
		baselineRun.suiteId !== graphRun.suiteId ||
		baselineRun.suiteChecksum !== graphRun.suiteChecksum
	) {
		throw new GraphRetrievalBenchmarkServiceError(
			"invalid_pair",
			"Baseline and graph runs do not form the requested immutable pair",
		);
	}
	return { baselineRun, graphRun };
}

export async function executeRetrievalOnlyGraphBenchmarkPair(
	db: DbClient,
	env: CloudflareEnv,
	input: {
		organizationId: string;
		pairedRunKey: string;
		baselineRunId: string;
		graphRunId: string;
		now: string;
	},
) {
	const pair = await requirePair(db, input);
	if (!pairUsesBuiltinRetrievalHarness(pair)) {
		throw new GraphRetrievalBenchmarkServiceError(
			"invalid_pair",
			"Only the fixed built-in retrieval harness can execute an eligible pair",
		);
	}
	if (
		pair.baselineRun.status === "completed" &&
		pair.graphRun.status === "completed" &&
		pair.baselineRun.eligible &&
		pair.graphRun.eligible
	) {
		return pair;
	}
	if (
		pair.baselineRun.status !== "running" ||
		pair.graphRun.status !== "running"
	) {
		throw new GraphRetrievalBenchmarkServiceError(
			"invalid_pair",
			"Retrieval execution requires both paired runs to be running",
		);
	}
	const initialProjection = await requireCertifiedGraphBenchmarkProjection(
		db,
		env,
		input.organizationId,
	);
	requirePairProjectionSnapshot(pair, initialProjection);
	const cases = await listGraphRetrievalBenchmarkCases(db, {
		organizationId: input.organizationId,
		suiteId: pair.graphRun.suiteId,
		limit: 1000,
	});
	const graphClient = getGraphClient(env);
	if (!graphClient) {
		throw new GraphRetrievalBenchmarkServiceError(
			"projection_not_ready",
			"Graph DB is not configured",
		);
	}
	for (const benchmarkCase of cases) {
		const baselineStartedAt = performance.now();
		const baselineFacts = await readCanonicalFacts(
			db,
			input.organizationId,
			benchmarkCase.anchorFactIds,
		);
		const baselineObservation = buildAnchorOnlyObservation(
			baselineFacts.map((fact) => fact.id),
		);
		await scoreAndRecordRetrievalOnlyObservation(db, env, {
			organizationId: input.organizationId,
			runId: pair.baselineRun.id,
			caseId: benchmarkCase.id,
			observationId: await deterministicBenchmarkUuid({
				mode: GRAPH_RETRIEVAL_HARNESS_MODE,
				runId: pair.baselineRun.id,
				caseId: benchmarkCase.id,
			}),
			origin: "builtin",
			observation: baselineObservation,
			latencyMs: performance.now() - baselineStartedAt,
			now: input.now,
		});

		const startedAt = performance.now();
		const traversals = await Promise.all(
			[...new Set(benchmarkCase.anchorFactIds)]
				.sort()
				.map((anchorFactId) =>
					graphClient.traverse(
						anchorFactId,
						input.organizationId,
						GRAPH_RETRIEVAL_MAX_DEPTH,
						GRAPH_RETRIEVAL_MAX_NODES_PER_ANCHOR,
					),
				),
		);
		const observation = buildProjectedGraphObservation({
			anchorFactIds: benchmarkCase.anchorFactIds,
			expectedFactIds: benchmarkCase.expectedFactIds,
			traversals,
			maxDepth: GRAPH_RETRIEVAL_MAX_DEPTH,
		});
		await scoreAndRecordRetrievalOnlyObservation(db, env, {
			organizationId: input.organizationId,
			runId: pair.graphRun.id,
			caseId: benchmarkCase.id,
			observationId: await deterministicBenchmarkUuid({
				mode: GRAPH_RETRIEVAL_HARNESS_MODE,
				runId: pair.graphRun.id,
				caseId: benchmarkCase.id,
			}),
			origin: "builtin",
			observation,
			latencyMs: performance.now() - startedAt,
			now: input.now,
		});
	}
	const finalProjection = await requireCertifiedGraphBenchmarkProjection(
		db,
		env,
		input.organizationId,
	);
	requirePairProjectionSnapshot(pair, finalProjection);
	return completeEligibleGraphRetrievalBenchmarkRunPair(db, {
		organizationId: input.organizationId,
		pairedRunKey: input.pairedRunKey,
		baselineRunId: pair.baselineRun.id,
		graphRunId: pair.graphRun.id,
		completedAt: input.now,
	});
}
