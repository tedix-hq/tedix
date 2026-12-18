import { and, eq } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import {
	type GraphBenchmarkProjectionSnapshot,
	type GraphRetrievalBenchmarkRun,
	type GraphRetrievalBenchmarkSuite,
	type GraphRetrievalGraduationEvaluation,
	graphRetrievalBenchmarkRuns as schemaGraphRetrievalBenchmarkRuns,
	graphRetrievalBenchmarkSuites as schemaGraphRetrievalBenchmarkSuites,
	graphRetrievalGraduationEvaluations as schemaGraphRetrievalGraduationEvaluations,
} from "../schema/graph-retrieval-benchmarks";
import {
	evaluateGraphRetrievalGraduation,
	type GraphRetrievalGraduationMode,
	type GraphRetrievalGraduationPolicy,
	type GraphRetrievalGraduationResult,
} from "./graph-retrieval-benchmark-scorer/graduation";
import { comparePairedGraphRetrievalCases } from "./graph-retrieval-benchmark-scorer/metrics";
import { matchesCertifiedGraphBenchmarkProjectionSnapshot } from "./graph-retrieval-benchmark-scorer/projection";
import { listGraphRetrievalBenchmarkResults } from "./benchmark-results";
import { GraphRetrievalBenchmarkError } from "./benchmark-suites";

export async function evaluateStoredGraphRetrievalGraduation(
	db: DbClient,
	input: {
		organizationId: string;
		pairedRunKey: string;
		mode?: GraphRetrievalGraduationMode;
		currentProjection: GraphBenchmarkProjectionSnapshot | null;
		policy?: Partial<Omit<GraphRetrievalGraduationPolicy, "mode">>;
	},
): Promise<{
	suite: GraphRetrievalBenchmarkSuite;
	baselineRun: GraphRetrievalBenchmarkRun;
	graphRun: GraphRetrievalBenchmarkRun;
	result: GraphRetrievalGraduationResult;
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
			),
		)
		.limit(2);
	const baselineRun = runs.find((run) => run.variant === "baseline");
	const graphRun = runs.find((run) => run.variant === "graph");
	if (!baselineRun || !graphRun) {
		throw new GraphRetrievalBenchmarkError(
			"incomplete_pair",
			"Paired baseline and graph runs are both required",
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
	if (!suite) {
		throw new GraphRetrievalBenchmarkError(
			"suite_not_found",
			"Paired run suite was not found",
		);
	}
	const [baselineResults, graphResults] = await Promise.all([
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
	const comparison = comparePairedGraphRetrievalCases({
		baseline: baselineResults,
		graph: graphResults,
	});
	const result = evaluateGraphRetrievalGraduation({
		suite: {
			status: suite.status,
			split: suite.split,
			caseCount: suite.caseCount,
		},
		pairIntegrity: {
			sameSuiteChecksum:
				baselineRun.suiteId === graphRun.suiteId &&
				baselineRun.suiteChecksum === graphRun.suiteChecksum,
			sameModel:
				baselineRun.modelProvider === graphRun.modelProvider &&
				baselineRun.modelId === graphRun.modelId &&
				baselineRun.modelVersion === graphRun.modelVersion,
			sameRetrievalPolicy:
				baselineRun.retrievalPolicyVersion === graphRun.retrievalPolicyVersion,
			sameSeed: baselineRun.seed === graphRun.seed,
			baselineCompleted: baselineRun.status === "completed",
			graphCompleted: graphRun.status === "completed",
			baselineEligible: baselineRun.eligible,
			graphEligible: graphRun.eligible,
			sameProjectionSnapshot: matchesCertifiedGraphBenchmarkProjectionSnapshot(
				baselineRun.projectionSnapshot,
				graphRun.projectionSnapshot,
			),
			noMissingCases:
				comparison.missingBaselineCaseIds.length === 0 &&
				comparison.missingGraphCaseIds.length === 0,
		},
		projection: graphRun.projectionSnapshot,
		currentProjection: input.currentProjection,
		baseline: comparison.baseline,
		graph: comparison.graph,
		paired: comparison.paired,
		mode: input.mode,
		policy: input.policy,
	});
	return { suite, baselineRun, graphRun, result };
}

export async function recordGraphRetrievalGraduationEvaluation(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		suiteId: string;
		baselineRunId: string;
		graphRunId: string;
		evaluatorVersion: string;
		result: GraphRetrievalGraduationResult;
		projectionSnapshot: GraphBenchmarkProjectionSnapshot;
		evaluatedAt: string;
	},
): Promise<GraphRetrievalGraduationEvaluation> {
	const graphRetrievalGraduationEvaluations = coreTable(
		db,
		schemaGraphRetrievalGraduationEvaluations,
	);
	const [created] = await db
		.insert(graphRetrievalGraduationEvaluations)
		.values({
			id: input.id,
			organizationId: input.organizationId,
			suiteId: input.suiteId,
			baselineRunId: input.baselineRunId,
			graphRunId: input.graphRunId,
			evaluatorVersion: input.evaluatorVersion,
			passed: input.result.passed,
			gates: input.result.gates,
			pairedMetrics: input.result.pairedMetrics,
			projectionSnapshot: input.projectionSnapshot,
			reasons: input.result.reasons,
			evaluatedAt: input.evaluatedAt,
		})
		.onConflictDoNothing()
		.returning();
	if (created) return created;
	const [existing] = await db
		.select()
		.from(graphRetrievalGraduationEvaluations)
		.where(
			and(
				eq(
					graphRetrievalGraduationEvaluations.baselineRunId,
					input.baselineRunId,
				),
				eq(graphRetrievalGraduationEvaluations.graphRunId, input.graphRunId),
				eq(
					graphRetrievalGraduationEvaluations.evaluatorVersion,
					input.evaluatorVersion,
				),
			),
		)
		.limit(1);
	if (existing?.id === input.id) return existing;
	throw new GraphRetrievalBenchmarkError(
		"graduation_conflict",
		"Paired run already has a different immutable graduation evaluation",
	);
}
