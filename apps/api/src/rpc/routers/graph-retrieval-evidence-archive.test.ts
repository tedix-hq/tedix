import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { createDbClient } from "@tedix/db/client";
import { getLatestGraphRetrievalPairEvaluation } from "@tedix/db/queries/graph-retrieval-runtime";
import { auditEvents } from "@tedix/db/schema/audit-events";
import {
	graphRetrievalBenchmarkResults,
	graphRetrievalBenchmarkRuns,
	graphRetrievalEvidenceArchives,
	graphRetrievalGraduationEvaluations,
} from "@tedix/db/schema/graph-retrieval-benchmarks";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { expect, it, vi } from "vite-plus/test";
import { apiKeyContext } from "../test-context";
import { graphRetrievalBenchmarksContractRouter } from "./graph-retrieval-benchmarks";

vi.mock("../../services/organization-storage-write", () => ({
	organizationStorageWrite: (
		_org: string,
		_kind: string,
		write: () => unknown,
	) => write(),
}));

const organizationId = "b54889cd-6dda-4124-ae9b-106a29e73e97";
const runId = "b3003ec3-aa8a-42ac-a492-ae189e72fb8d";
const activeRunId = "13439dbc-ae91-49e4-9647-90c0de850888";
const evaluationId = "2cfa3496-f22c-41ad-bb83-58e5ec001c78";
const currentEvaluationId = "c2c4def2-4203-441e-b6cb-44baf628a65d";
const projection = '{"configured":true,"healthy":true,"passesGate":true}';
const metrics = JSON.stringify({
	factRecall: 1,
	factPrecision: 1,
	edgeRecall: 1,
	edgePrecision: 1,
	pathValidity: 1,
	expectedPathCoverage: 1,
	temporalAccuracy: 1,
	forbiddenFactRate: 0,
	citationRecall: 0,
	citationPrecision: 0,
	unsupportedInferenceRate: 0,
	answerScore: 0,
});

function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys=OFF");
	sqlite.exec(
		schemaDdl(
			graphRetrievalBenchmarkRuns,
			graphRetrievalBenchmarkResults,
			graphRetrievalGraduationEvaluations,
			graphRetrievalEvidenceArchives,
			auditEvents,
		),
	);
	const aggregate = JSON.stringify({
		...JSON.parse(metrics),
		caseCount: 2,
		passedCaseCount: 2,
		p95LatencyMs: 10,
		meanLatencyMs: 10,
		meanInputTokens: 0,
		meanOutputTokens: 0,
		meanCostUsd: 0,
	});
	const insertRun = sqlite.prepare(`INSERT INTO graph_retrieval_benchmark_runs
		(id, organization_id, suite_id, suite_checksum, paired_run_key, variant, retrieval_policy_version,
		 model_provider, model_id, model_version, projection_snapshot, seed, status, case_count,
		 aggregate_metrics, started_at, completed_at)
		VALUES (?, ?, 'suite', 'checksum', ?, 'graph', 'v1', 'fixture', 'fixture', 'v1', ?, 0, ?, ?, ?, 'now', ?)`);
	insertRun.run(
		runId,
		organizationId,
		"pair",
		projection,
		"completed",
		2,
		aggregate,
		"now",
	);
	insertRun.run(
		activeRunId,
		organizationId,
		"active-pair",
		projection,
		"running",
		0,
		null,
		null,
	);
	const insertResult =
		sqlite.prepare(`INSERT INTO graph_retrieval_benchmark_results
		(id, organization_id, run_id, case_id, retrieved_fact_ids, metrics, input_tokens,
		 output_tokens, latency_ms, cost_usd, passed, created_at)
		VALUES (?, ?, ?, ?, ?, ?, 0, 0, 10, 0, 1, 'now')`);
	insertResult.run(
		"result-z",
		organizationId,
		runId,
		"case-z",
		'["fact-z"]',
		metrics,
	);
	insertResult.run(
		"result-a",
		organizationId,
		runId,
		"case-a",
		'["fact-c","fact-a"]',
		metrics,
	);
	const insertEvaluation =
		sqlite.prepare(`INSERT INTO graph_retrieval_graduation_evaluations
		(id, organization_id, suite_id, baseline_run_id, graph_run_id, evaluator_version,
		 passed, gates, paired_metrics, projection_snapshot, reasons, evaluated_at)
		VALUES (?, ?, 'suite', 'baseline', ?, ?, ?, ?, '{"recall":1}', ?, ?, '2026-12-04T00:00:00Z')`);
	insertEvaluation.run(
		currentEvaluationId,
		organizationId,
		runId,
		"v2",
		1,
		"{}",
		projection,
		"[]",
	);
	insertEvaluation.run(
		evaluationId,
		organizationId,
		runId,
		"v1",
		0,
		'{"recall":{"passed":false,"required":1,"actual":0}}',
		projection,
		'["second","first"]',
	);
	const db = createDbClient(createD1Facade(sqlite));
	return { sqlite, db };
}

function objectStore(objects: Map<string, Uint8Array<ArrayBuffer>>) {
	const get = vi.fn(async (key: string) => {
		const bytes = objects.get(key);
		return bytes
			? {
					size: bytes.byteLength,
					arrayBuffer: async () => bytes.slice().buffer,
				}
			: null;
	});
	const put = vi.fn(async (key: string, bytes: Uint8Array<ArrayBuffer>) => {
		if (!objects.has(key)) objects.set(key, bytes.slice());
	});
	return { bucket: { get, put } as unknown as R2Bucket, put };
}

it("replays both archive policies through historical reads with the same IDs, digests and ordering", async () => {
	const { sqlite, db } = fixture();
	const objects = new Map<string, Uint8Array<ArrayBuffer>>();
	const { bucket, put } = objectStore(objects);
	const client = (TEDI_R2_BUCKET: R2Bucket, scopes = ["platform:admin"]) =>
		createRouterClient(graphRetrievalBenchmarksContractRouter, {
			context: apiKeyContext({
				db,
				organizationId,
				scopes,
				env: { TEDI_R2_BUCKET } as CloudflareEnv,
			}),
		});
	const live = client(bucket);
	const benchmark = { policy: "benchmark", sourceId: runId } as const;
	const graduation = { policy: "graduation", sourceId: evaluationId } as const;
	const pair = { organizationId, pairedRunKey: "pair" };
	const beforeRun = await live.getRun({ runId });
	const beforeEvaluation = await live.getEvaluation({ evaluationId });
	expect(beforeRun.results.map((result) => result.id)).toEqual([
		"result-a",
		"result-z",
	]);
	expect((await getLatestGraphRetrievalPairEvaluation(db, pair))?.id).toBe(
		currentEvaluationId,
	);

	await expect(
		client(bucket, []).archiveEvidence(benchmark),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	await expect(
		live.archiveEvidence({ ...benchmark, sourceId: activeRunId }),
	).rejects.toMatchObject({ code: "CONFLICT" });
	await expect(
		live.getEvaluation({ evaluationId, organizationId: crypto.randomUUID() }),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
	expect(put).not.toHaveBeenCalled();
	const runReceipt = await live.archiveEvidence(benchmark);
	const evaluationReceipt = await live.archiveEvidence(graduation);
	for (const receipt of [runReceipt, evaluationReceipt]) {
		const key = `graph-retrieval-evidence/v1/${organizationId}/${receipt.policy}/${receipt.sha256}.json`;
		const bytes = objects.get(key)!;
		expect(await sha256Hex(bytes)).toBe(receipt.sha256);
		expect(bytes.byteLength).toBe(receipt.bytes);
	}

	// Replay exact archived bytes into a fresh store and simulate the later removal of
	// inline bodies in this fixture only; core IDs, ordering columns and verdicts stay.
	const replayObjects = new Map(
		[...objects].map(([key, bytes]) => [key, bytes.slice()]),
	);
	const replay = objectStore(replayObjects);
	const restored = client(replay.bucket);
	sqlite.exec(`UPDATE graph_retrieval_benchmark_results SET retrieved_fact_ids = '[]';
		UPDATE graph_retrieval_graduation_evaluations SET gates = '{}', paired_metrics = '{}', reasons = '[]';`);
	const digest = (value: unknown) => sha256Hex(stableStringify(value));
	const afterRun = await restored.getRun({ runId });
	const afterEvaluation = await restored.getEvaluation({ evaluationId });
	expect(await digest(afterRun)).toBe(await digest(beforeRun));
	expect(await digest(afterEvaluation)).toBe(await digest(beforeEvaluation));
	expect(afterEvaluation.passed).toBe(false);
	expect((await getLatestGraphRetrievalPairEvaluation(db, pair))?.id).toBe(
		currentEvaluationId,
	);
	await expect(restored.archiveEvidence(benchmark)).resolves.toEqual(
		runReceipt,
	);
	await expect(restored.archiveEvidence(graduation)).resolves.toEqual(
		evaluationReceipt,
	);
	expect(replay.put).not.toHaveBeenCalled();

	const corrupted = [...replayObjects.values()][0]!;
	corrupted[0] ^= 1;
	await expect(restored.getRun({ runId })).rejects.toThrow(
		"Graph retrieval archive digest mismatch",
	);
	replayObjects.clear();
	await expect(restored.getEvaluation({ evaluationId })).rejects.toThrow(
		"Graph retrieval archive is missing",
	);
	sqlite.close();
});
