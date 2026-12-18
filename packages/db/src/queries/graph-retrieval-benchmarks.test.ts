import { describe, expect, it, vi } from "vite-plus/test";
import { createDbClient } from "../client";
import type {
	GraphBenchmarkAggregateMetrics,
	GraphBenchmarkCaseMetrics,
	GraphBenchmarkProjectionSnapshot,
} from "../schema/graph-retrieval-benchmarks";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import {
	type CanonicalBenchmarkFact,
	validateCanonicalGraphPath,
} from "./graph-retrieval-benchmark-scorer/canonical-graph";
import {
	EXACT_RETRIEVAL_ONLY_CASE_THRESHOLDS,
	scoreGraphRetrievalCase,
} from "./graph-retrieval-benchmark-scorer/case-scoring";
import { evaluateGraphRetrievalGraduation } from "./graph-retrieval-benchmark-scorer/graduation";
import { recordGraphRetrievalBenchmarkResult } from "./benchmark-results";
import { startGraphRetrievalBenchmarkRunPair } from "./benchmark-runs";
import {
	addGraphRetrievalBenchmarkCase,
	createGraphRetrievalBenchmarkSuite,
	type GraphRetrievalBenchmarkError,
	lockGraphRetrievalBenchmarkSuite,
} from "./benchmark-suites";
import {
	completeEligibleGraphRetrievalBenchmarkRunPair,
	completeGraphRetrievalBenchmarkRun,
} from "./graph-retrieval-benchmarks";
import {
	evaluateStoredGraphRetrievalGraduation,
	recordGraphRetrievalGraduationEvaluation,
} from "./graph-retrieval-graduation";

type Db = ReturnType<typeof createDbClient>;

function fixture() {
	const sqlite = createMigratedSqlite();
	sqlite
		.prepare("INSERT INTO organizations (id, name, slug) VALUES (?, ?, ?)")
		.run("org-1", "Example", "example");
	return { db: createDbClient(createD1Facade(sqlite)), sqlite };
}

const T0 = "2026-07-26T10:00:00.000Z";
const T1 = "2026-07-26T10:01:00.000Z";
const T2 = "2026-07-26T10:02:00.000Z";
const T3 = "2026-07-26T10:03:00.000Z";
const projection = {
	configured: true,
	healthy: true,
	passesGate: true,
	state: "ready",
	projectionEpoch: "d1:42",
	persistedWatermark: 42,
	gdsWatermark: 42,
	gdsEpoch: "d1:42",
	nodeMismatchCount: 0,
	edgeMismatchCount: 0,
	lifecycleMismatchCount: 0,
	certifiedAt: T0,
} as const;
const expectedEdge = {
	sourceFactId: "fact-a",
	targetFactId: "fact-b",
	relationType: "requires",
};
const expectedPath = { factIds: ["fact-a", "fact-b"], edges: [expectedEdge] };
const canonicalFact = (id: string): CanonicalBenchmarkFact => ({
	id,
	organizationId: "org-1",
	validFrom: "2026-01-01T00:00:00.000Z",
	validTo: null,
	archivedAt: null,
});
const canonicalFacts = [canonicalFact("fact-a"), canonicalFact("fact-b")];
const perfectRetrievalMetrics: GraphBenchmarkCaseMetrics = {
	factRecall: 1,
	factPrecision: 1,
	edgeRecall: 1,
	edgePrecision: 1,
	pathValidity: 1,
	expectedPathCoverage: 1,
	temporalAccuracy: 1,
	forbiddenFactRate: 0,
	citationRecall: 0,
	citationPrecision: 1,
	unsupportedInferenceRate: 0,
	answerScore: 0,
};
const anchorOnlyRetrievalMetrics: GraphBenchmarkCaseMetrics = {
	...perfectRetrievalMetrics,
	factRecall: 0.5,
	edgeRecall: 0,
	pathValidity: 0,
	expectedPathCoverage: 0,
};

function perfectRetrievalAggregate(
	overrides: Partial<GraphBenchmarkAggregateMetrics> = {},
): GraphBenchmarkAggregateMetrics {
	return {
		...perfectRetrievalMetrics,
		caseCount: 20,
		passedCaseCount: 20,
		p95LatencyMs: 12,
		meanLatencyMs: 12,
		meanInputTokens: 0,
		meanOutputTokens: 0,
		meanCostUsd: 0,
		...overrides,
	};
}

const eligiblePairIntegrity = {
	sameSuiteChecksum: true,
	sameModel: true,
	sameRetrievalPolicy: true,
	sameSeed: true,
	baselineCompleted: true,
	graphCompleted: true,
	baselineEligible: true,
	graphEligible: true,
	sameProjectionSnapshot: true,
	noMissingCases: true,
};

const perfectPairedMetrics = {
	pairedCaseCount: 20,
	answerScoreLift: 0,
	factRecallLift: 0,
	factPrecisionLift: 0,
	edgeRecallLift: 0,
	pathValidityLift: 0,
	expectedPathCoverageLift: 0,
	temporalAccuracyLift: 0,
	unsupportedInferenceRateDelta: 0,
	forbiddenFactRateDelta: 0,
	p95LatencyMsDelta: 2,
	meanTokenDelta: 0,
	meanCostUsdDelta: 0,
};

type GraduationInput = Parameters<typeof evaluateGraphRetrievalGraduation>[0];

function graduate(overrides: Partial<GraduationInput> = {}) {
	return evaluateGraphRetrievalGraduation({
		suite: { status: "locked", split: "locked_test", caseCount: 20 },
		pairIntegrity: eligiblePairIntegrity,
		projection,
		currentProjection: projection,
		baseline: perfectRetrievalAggregate({
			p95LatencyMs: 10,
			meanLatencyMs: 10,
		}),
		graph: perfectRetrievalAggregate(),
		paired: perfectPairedMetrics,
		mode: "retrieval_only",
		...overrides,
	});
}

const builtinIdentity = {
	retrievalPolicyVersion: "anchor-vs-projected-path-expansion-v1",
	harnessVersionId: "builtin:1",
	modelProvider: "none",
	modelId: "deterministic-retrieval-only",
	modelVersion: "1",
	seed: 0,
};

function startPair(
	db: Db,
	pairedRunKey: string,
	overrides: Partial<
		typeof builtinIdentity & {
			startedAt: string;
			projectionSnapshot: GraphBenchmarkProjectionSnapshot;
		}
	> = {},
) {
	const common = {
		organizationId: "org-1",
		suiteId: "suite-1",
		suiteChecksum: "suite-checksum-1",
		pairedRunKey,
		...builtinIdentity,
		projectionSnapshot: projection,
		startedAt: T1,
		...overrides,
	};
	return startGraphRetrievalBenchmarkRunPair(db, {
		baseline: {
			...common,
			id: `${pairedRunKey}-baseline`,
			variant: "baseline",
		},
		graph: { ...common, id: `${pairedRunKey}-graph`, variant: "graph" },
	});
}

type ResultInput = Parameters<typeof recordGraphRetrievalBenchmarkResult>[1];

function recordAnchorOnly(
	db: Db,
	runId: string,
	overrides: Partial<ResultInput> = {},
) {
	return recordGraphRetrievalBenchmarkResult(db, {
		id: `${runId}-case-1`,
		organizationId: "org-1",
		runId,
		caseId: "case-1",
		origin: "builtin",
		retrievedFactIds: ["fact-a"],
		metrics: anchorOnlyRetrievalMetrics,
		inputTokens: 0,
		outputTokens: 0,
		latencyMs: 10,
		costUsd: 0,
		passed: false,
		failureReasons: ["baseline anchor-only control"],
		createdAt: T2,
		...overrides,
	});
}

function recordPerfectPath(
	db: Db,
	runId: string,
	overrides: Partial<ResultInput> = {},
) {
	return recordAnchorOnly(db, runId, {
		retrievedFactIds: ["fact-a", "fact-b"],
		returnedEdges: [expectedEdge],
		returnedPaths: [expectedPath],
		metrics: perfectRetrievalMetrics,
		latencyMs: 12,
		passed: true,
		failureReasons: [],
		...overrides,
	});
}

async function seedLockedSuite(db: Db, caseCount = 1) {
	await createGraphRetrievalBenchmarkSuite(db, {
		id: "suite-1",
		organizationId: "org-1",
		name: "graph-grounding",
		version: 1,
		split: "locked_test",
		sourceCommit: "deadbeef",
		createdByType: "tedi",
		createdById: "cto",
		createdAt: T0,
	});
	for (let index = 1; index <= caseCount; index++) {
		await addGraphRetrievalBenchmarkCase(db, {
			id: `case-${index}`,
			organizationId: "org-1",
			suiteId: "suite-1",
			expectedSuiteRevision: index - 1,
			caseKey: `canonical-path-${index}`,
			query: "What does fact A require?",
			anchorFactIds: ["fact-a"],
			expectedFactIds: ["fact-a", "fact-b"],
			expectedEdges: [expectedEdge],
			expectedPaths: [expectedPath],
			forbiddenFactIds: ["fact-stale"],
			validAt: T1,
			answerRubric: { mustMention: "fact-b" },
			checksum: `case-checksum-${index}`,
			createdAt: T0,
		});
	}
	return lockGraphRetrievalBenchmarkSuite(db, {
		organizationId: "org-1",
		suiteId: "suite-1",
		expectedRevision: caseCount,
		minimumCaseCount: caseCount,
		definitionChecksum: "suite-checksum-1",
		lockedAt: T1,
	});
}

describe("canonical graph path scoring", () => {
	it("validates every node, temporal lifecycle, and edge against D1 truth", () => {
		const factsById = new Map(canonicalFacts.map((fact) => [fact.id, fact]));
		const context = {
			organizationId: "org-1",
			validAt: T1,
			factsById,
			canonicalEdgeKeys: new Set(["fact-a\u001frequires\u001ffact-b"]),
		};
		expect(validateCanonicalGraphPath(expectedPath, context)).toBe(true);
		expect(
			validateCanonicalGraphPath(
				{
					factIds: ["fact-a", "fact-b"],
					edges: [{ ...expectedEdge, relationType: "invented" }],
				},
				context,
			),
		).toBe(false);
		const staleFacts = new Map(factsById);
		staleFacts.set("fact-b", {
			...canonicalFacts[1]!,
			validTo: "2026-06-01T00:00:00.000Z",
		});
		expect(
			validateCanonicalGraphPath(expectedPath, {
				...context,
				factsById: staleFacts,
			}),
		).toBe(false);
	});

	it("scores graph evidence without treating a returned path as self-validating", () => {
		const scored = scoreGraphRetrievalCase({
			expectation: {
				organizationId: "org-1",
				validAt: T1,
				expectedFactIds: ["fact-a", "fact-b"],
				expectedEdges: [expectedEdge],
				expectedPaths: [expectedPath],
				forbiddenFactIds: ["fact-stale"],
			},
			observation: {
				retrievedFactIds: ["fact-a", "fact-b"],
				returnedEdges: [expectedEdge],
				returnedPaths: [expectedPath],
				citedFactIds: ["fact-a", "fact-b"],
				claimSupport: [{ claimId: "claim-1", citedFactIds: ["fact-b"] }],
				answerScore: 0.95,
				inputTokens: 100,
				outputTokens: 20,
				latencyMs: 100,
				costUsd: 0.01,
			},
			canonicalFacts,
			canonicalEdges: [{ ...expectedEdge, organizationId: "org-1" }],
		});
		expect(scored.passed).toBe(true);
		expect(scored.metrics).toMatchObject({
			factRecall: 1,
			edgeRecall: 1,
			pathValidity: 1,
			expectedPathCoverage: 1,
			temporalAccuracy: 1,
			unsupportedInferenceRate: 0,
		});
	});

	it("uses exact retrieval-only thresholds instead of accepting an 0.8 partial hit", () => {
		const facts = Array.from({ length: 5 }, (_, index) =>
			canonicalFact(`exact-${index + 1}`),
		);
		const input = {
			expectation: {
				organizationId: "org-1",
				validAt: T1,
				expectedFactIds: facts.map((fact) => fact.id),
				expectedEdges: [],
				expectedPaths: [],
				forbiddenFactIds: [],
			},
			observation: {
				retrievedFactIds: facts.slice(0, 4).map((fact) => fact.id),
				returnedEdges: [],
				returnedPaths: [],
				citedFactIds: [],
				claimSupport: [],
				answerScore: 1,
				inputTokens: 0,
				outputTokens: 0,
				latencyMs: 1,
				costUsd: 0,
			},
			canonicalFacts: facts,
			canonicalEdges: [],
		};
		expect(scoreGraphRetrievalCase(input).passed).toBe(true);
		const exact = scoreGraphRetrievalCase({
			...input,
			thresholds: EXACT_RETRIEVAL_ONLY_CASE_THRESHOLDS,
		});
		expect(exact.passed).toBe(false);
		expect(exact.metrics.factRecall).toBe(0.8);
		expect(exact.failureReasons).toContain("fact recall 0.8 < 1");
	});
});

describe("locked D1 graph benchmark ledger", () => {
	it("makes cases immutable and rejects additions after the suite lock", async () => {
		const { db, sqlite } = fixture();
		const suite = await seedLockedSuite(db);
		expect(suite).toMatchObject({
			status: "locked",
			revision: 1,
			caseCount: 1,
		});
		expect(() =>
			sqlite
				.prepare(
					"UPDATE graph_retrieval_benchmark_cases SET query = 'rewrite' WHERE id = 'case-1'",
				)
				.run(),
		).toThrow(/immutable/);
		await expect(
			addGraphRetrievalBenchmarkCase(db, {
				id: "case-2",
				organizationId: "org-1",
				suiteId: "suite-1",
				expectedSuiteRevision: 1,
				caseKey: "late-case",
				query: "late",
				expectedFactIds: ["fact-a"],
				validAt: T1,
				checksum: "case-checksum-2",
				createdAt: T2,
			}),
		).rejects.toMatchObject<Partial<GraphRetrievalBenchmarkError>>({
			reason: "case_conflict",
		});
		expect(() =>
			sqlite
				.prepare(
					"UPDATE graph_retrieval_benchmark_suites SET name = 'rewritten' WHERE id = 'suite-1'",
				)
				.run(),
		).toThrow(/definition is immutable/);
	});

	it("rethrows the batch error when no runs exist for the pair", async () => {
		const { db } = fixture();
		await seedLockedSuite(db);
		const batchError = new Error("Batch timed out");
		vi.spyOn(db, "batch").mockRejectedValueOnce(batchError);

		await expect(startPair(db, "pair-timeout")).rejects.toBe(batchError);
	});

	it("rolls back pair creation when either variant conflicts", async () => {
		const { db, sqlite } = fixture();
		await seedLockedSuite(db);
		sqlite
			.prepare(
				`INSERT INTO graph_retrieval_benchmark_runs (id, organization_id, suite_id, suite_checksum, paired_run_key, variant, status, retrieval_policy_version, harness_version_id, model_provider, model_id, model_version, projection_snapshot, seed, started_at)
				VALUES ('existing-baseline', 'org-1', 'suite-1', 'suite-checksum-1', 'pair-conflict', 'baseline', 'running', 'policy-1', 'harness-1', 'none', 'retrieval', '1', ?, 1, ?)`,
			)
			.run(JSON.stringify(projection), T1);
		await expect(startPair(db, "pair-conflict")).rejects.toMatchObject<
			Partial<GraphRetrievalBenchmarkError>
		>({ reason: "run_conflict" });
		expect(
			sqlite
				.prepare(
					"SELECT id, variant FROM graph_retrieval_benchmark_runs WHERE paired_run_key = ?",
				)
				.all("pair-conflict"),
		).toEqual([{ id: "existing-baseline", variant: "baseline" }]);
	});

	it("keeps otherwise passing manually completed gold runs ineligible", async () => {
		const { db, sqlite } = fixture();
		await seedLockedSuite(db);
		const pair = await startPair(db, "pair-1", {
			retrievalPolicyVersion: "policy-1",
			harnessVersionId: "harness-1",
			modelProvider: "openai",
			modelId: "gpt-test",
			modelVersion: "2026-07",
			seed: 42,
		});
		await recordAnchorOnly(db, pair.baselineRun.id, {
			origin: "manual",
			metrics: { ...anchorOnlyRetrievalMetrics, answerScore: 0.65 },
			latencyMs: 100,
		});
		await recordPerfectPath(db, pair.graphRun.id, {
			origin: "manual",
			metrics: { ...perfectRetrievalMetrics, answerScore: 0.9 },
			latencyMs: 110,
		});
		for (const runId of [pair.baselineRun.id, pair.graphRun.id]) {
			await completeGraphRetrievalBenchmarkRun(db, {
				organizationId: "org-1",
				runId,
				completedAt: T3,
			});
		}

		const evaluation = await evaluateStoredGraphRetrievalGraduation(db, {
			organizationId: "org-1",
			pairedRunKey: "pair-1",
			currentProjection: projection,
			policy: {
				minPairedCases: 1,
				minAnswerScoreLift: 0.2,
				minExpectedPathCoverageLift: 0.5,
				maxP95LatencyRatio: 1.2,
				maxMeanTokenRatio: 1.1,
				maxMeanCostRatio: 1.2,
			},
		});
		expect(evaluation.result.passed).toBe(false);
		expect(evaluation.baselineRun.eligible).toBe(false);
		expect(evaluation.graphRun.eligible).toBe(false);
		expect(evaluation.result.gates).toMatchObject({
			pair_baselineEligible: { passed: false, actual: false },
			pair_graphEligible: { passed: false, actual: false },
		});
		expect(evaluation.result.pairedMetrics).toMatchObject({
			pairedCaseCount: 1,
			answerScoreLift: 0.25,
			expectedPathCoverageLift: 1,
		});
		await recordGraphRetrievalGraduationEvaluation(db, {
			id: "graduation-1",
			organizationId: "org-1",
			suiteId: "suite-1",
			baselineRunId: pair.baselineRun.id,
			graphRunId: pair.graphRun.id,
			evaluatorVersion: "graph-grounding-v1",
			result: evaluation.result,
			projectionSnapshot: projection,
			evaluatedAt: T3,
		});
		expect(() =>
			sqlite
				.prepare(
					"UPDATE graph_retrieval_graduation_evaluations SET passed = 0 WHERE id = 'graduation-1'",
				)
				.run(),
		).toThrow(/immutable/);
	});

	it("rejects a manual result that pre-seeds a built-in deterministic result id", async () => {
		const { db, sqlite } = fixture();
		await seedLockedSuite(db);
		const pair = await startPair(db, "pair-preseed");
		const preseededId = "public-deterministic-result-id";
		await recordAnchorOnly(db, pair.baselineRun.id, {
			id: preseededId,
			origin: "manual",
		});
		expect(() =>
			sqlite
				.prepare(
					"UPDATE graph_retrieval_benchmark_results SET origin = 'builtin' WHERE id = ?",
				)
				.run(preseededId),
		).toThrow(/immutable/);
		await expect(
			recordAnchorOnly(db, pair.baselineRun.id, { id: preseededId }),
		).rejects.toMatchObject<Partial<GraphRetrievalBenchmarkError>>({
			reason: "case_conflict",
		});
		await recordPerfectPath(db, pair.graphRun.id);
		await expect(
			completeEligibleGraphRetrievalBenchmarkRunPair(db, {
				organizationId: "org-1",
				pairedRunKey: "pair-preseed",
				baselineRunId: pair.baselineRun.id,
				graphRunId: pair.graphRun.id,
				completedAt: T3,
			}),
		).rejects.toMatchObject<Partial<GraphRetrievalBenchmarkError>>({
			reason: "run_conflict",
		});
	});

	it("atomically executes an idempotent perfect 20-case built-in retrieval pair as eligible", async () => {
		const { db, sqlite } = fixture();
		await seedLockedSuite(db, 20);
		const started = await startPair(db, "pair-builtin");
		const replayedStart = await startPair(db, "pair-builtin", {
			projectionSnapshot: { ...projection, certifiedAt: T2 },
			startedAt: T2,
		});
		expect(replayedStart).toMatchObject({
			baselineRun: { id: started.baselineRun.id, eligible: false },
			graphRun: { id: started.graphRun.id, eligible: false },
		});
		expect(
			sqlite
				.prepare(
					"SELECT COUNT(*) AS count FROM graph_retrieval_benchmark_runs WHERE paired_run_key = ?",
				)
				.get("pair-builtin"),
		).toEqual({ count: 2 });

		for (let index = 1; index <= 20; index++) {
			const caseId = `case-${index}`;
			await recordAnchorOnly(db, started.baselineRun.id, {
				id: `baseline-${caseId}`,
				caseId,
			});
			await recordPerfectPath(db, started.graphRun.id, {
				id: `graph-${caseId}`,
				caseId,
			});
		}
		const completionInput = {
			organizationId: "org-1",
			pairedRunKey: "pair-builtin",
			baselineRunId: started.baselineRun.id,
			graphRunId: started.graphRun.id,
			completedAt: T3,
		};
		const completed = await completeEligibleGraphRetrievalBenchmarkRunPair(
			db,
			completionInput,
		);
		expect(completed).toMatchObject({
			baselineRun: { status: "completed", eligible: true, caseCount: 20 },
			graphRun: { status: "completed", eligible: true, caseCount: 20 },
		});
		expect(
			await completeEligibleGraphRetrievalBenchmarkRunPair(db, completionInput),
		).toEqual(completed);

		const evaluation = await evaluateStoredGraphRetrievalGraduation(db, {
			organizationId: "org-1",
			pairedRunKey: "pair-builtin",
			mode: "retrieval_only",
			currentProjection: projection,
		});
		expect(evaluation.result.passed).toBe(true);
		expect(evaluation.result.gates).toMatchObject({
			graduation_mode: { passed: true, actual: "retrieval_only" },
			pair_baselineEligible: { passed: true, actual: true },
			pair_graphEligible: { passed: true, actual: true },
			projection_snapshot_current: { passed: true },
			retrieval_latency_basis: { actual: "measured_baseline_ratio" },
		});
		expect(evaluation.result.gates.answer_score_lift).toBeUndefined();
		expect(evaluation.result.gates.mean_token_budget).toBeUndefined();
		expect(evaluation.result.gates.mean_cost_budget).toBeUndefined();
	});
});

describe("fail-closed graph graduation", () => {
	it("fails when projection or paired metrics are absent", () => {
		const result = graduate({
			pairIntegrity: {
				...eligiblePairIntegrity,
				sameProjectionSnapshot: false,
			},
			projection: null,
			currentProjection: null,
			baseline: null,
			graph: null,
			paired: null,
			mode: undefined,
		});
		expect(result.passed).toBe(false);
		expect(result.gates.projection_passes_gate).toMatchObject({
			passed: false,
			actual: null,
		});
		expect(result.gates.finite_complete_metrics?.passed).toBe(false);
	});

	it("fails non-finite economics rather than serializing an accidental green", () => {
		const full = perfectRetrievalAggregate({
			citationRecall: 1,
			answerScore: 1,
			p95LatencyMs: 0,
			meanLatencyMs: 0,
		});
		const result = graduate({
			baseline: full,
			graph: { ...full, meanCostUsd: Number.NaN },
			paired: {
				...perfectPairedMetrics,
				answerScoreLift: 0.1,
				p95LatencyMsDelta: 0,
				meanCostUsdDelta: Number.NaN,
			},
			mode: undefined,
		});
		expect(result.passed).toBe(false);
		expect(result.gates.finite_complete_metrics?.passed).toBe(false);
		expect(result.gates.mean_cost_budget?.passed).toBe(false);
	});

	it("fails retrieval-only graduation when strict graph evidence degrades", () => {
		const result = graduate({
			graph: perfectRetrievalAggregate({
				factPrecision: 0.99,
				edgePrecision: 0.99,
				pathValidity: 0.99,
				expectedPathCoverage: 0.99,
				temporalAccuracy: 0.99,
			}),
			paired: {
				...perfectPairedMetrics,
				factPrecisionLift: -0.01,
				pathValidityLift: -0.01,
				expectedPathCoverageLift: -0.01,
				temporalAccuracyLift: -0.01,
			},
		});
		expect(result.passed).toBe(false);
		expect(result.gates).toMatchObject({
			graph_fact_precision: { passed: false },
			graph_edge_precision: { passed: false },
			graph_path_validity: { passed: false },
			graph_expected_path_coverage: { passed: false },
			graph_temporal_accuracy: { passed: false },
		});
	});

	it("fails retrieval-only graduation when any graph case failed scoring", () => {
		const result = graduate({
			graph: perfectRetrievalAggregate({ passedCaseCount: 19 }),
		});
		expect(result.passed).toBe(false);
		expect(result.gates.graph_all_cases_passed).toMatchObject({
			passed: false,
			actual: "19/20",
			required: "20/20",
		});
	});

	it("fails when the current certified projection watermark or epoch drifts", () => {
		const result = graduate({
			currentProjection: {
				...projection,
				projectionEpoch: "d1:43",
				persistedWatermark: 43,
			},
		});
		expect(result.passed).toBe(false);
		expect(result.gates.projection_snapshot_current).toMatchObject({
			passed: false,
			actual: "d1:43@43",
			required: "d1:42@42",
		});
	});
});
