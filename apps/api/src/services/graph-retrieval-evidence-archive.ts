import {
	GraphRetrievalBenchmarkResultSchema,
	GraphRetrievalGraduationEvaluationSchema,
} from "@tedix/api-contract/contracts/graph-retrieval-benchmarks";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import type { DbClient } from "@tedix/db/client";
import { listGraphRetrievalBenchmarkResults } from "@tedix/db/queries/benchmark-results";
import { getGraphRetrievalBenchmarkRun } from "@tedix/db/queries/graph-retrieval-benchmarks";
import {
	getGraphRetrievalEvidenceArchive,
	getGraphRetrievalGraduationEvaluation,
	type GraphRetrievalArchiveScope,
	publishGraphRetrievalEvidenceArchive,
} from "@tedix/db/queries/graph-retrieval-evidence-archive";
import type { GraphRetrievalGraduationEvaluation } from "@tedix/db/schema/graph-retrieval-benchmarks";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import * as z from "zod";
import { createError, ErrorCodes } from "../rpc/orpc";
import { organizationStorageWrite } from "./organization-storage-write";

const MAX_ARCHIVE_BYTES = 1024 * 1024;
const BenchmarkEvidence = z.array(
	GraphRetrievalBenchmarkResultSchema.pick({
		id: true,
		caseId: true,
		retrievedFactIds: true,
		returnedEdges: true,
		returnedPaths: true,
		answer: true,
		citedFactIds: true,
		claimSupport: true,
		failureReasons: true,
		traceArtifactUri: true,
	}),
);
const GraduationEvidence = GraphRetrievalGraduationEvaluationSchema.pick({
	gates: true,
	pairedMetrics: true,
	projectionSnapshot: true,
	reasons: true,
});
const ArchiveEnvelope = z.object({
	organizationId: z.string(),
	policy: z.enum(["benchmark", "graduation"]),
	sourceId: z.string(),
	evidence: z.unknown(),
});

export function graphRetrievalEvidenceArchivePrefix(organizationId: string) {
	return `graph-retrieval-evidence/v1/${encodeURIComponent(organizationId)}/`;
}

function archiveKey(scope: GraphRetrievalArchiveScope, sha256: string) {
	return `${graphRetrievalEvidenceArchivePrefix(scope.organizationId)}${scope.policy}/${sha256}.json`;
}

async function readVerifiedObject(
	bucket: R2Bucket,
	key: string,
	sha256: string,
	size: number,
) {
	if (!/^[a-f0-9]{64}$/.test(sha256) || size <= 0 || size > MAX_ARCHIVE_BYTES) {
		throw new Error("Invalid graph retrieval archive index");
	}
	const object = await bucket.get(key);
	if (!object || object.size !== size) {
		throw new Error("Graph retrieval archive is missing or has the wrong size");
	}
	const bytes = await object.arrayBuffer();
	if (bytes.byteLength !== size || (await sha256Hex(bytes)) !== sha256) {
		throw new Error("Graph retrieval archive digest mismatch");
	}
	return bytes;
}

async function readArchive(
	db: DbClient,
	bucket: R2Bucket,
	scope: GraphRetrievalArchiveScope,
) {
	const index = await getGraphRetrievalEvidenceArchive(db, scope);
	if (!index) return null;
	const bytes = await readVerifiedObject(
		bucket,
		archiveKey(scope, index.sha256),
		index.sha256,
		index.bytes,
	);
	const body = ArchiveEnvelope.parse(
		JSON.parse(
			new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
		),
	);
	if (
		body.organizationId !== scope.organizationId ||
		body.policy !== scope.policy ||
		body.sourceId !== scope.sourceId
	) {
		throw new Error("Graph retrieval archive identity mismatch");
	}
	return { index, evidence: body.evidence };
}

export async function readGraphBenchmarkRun(
	db: DbClient,
	bucket: R2Bucket,
	scope: { organizationId: string; runId: string },
) {
	const [run, results] = await Promise.all([
		getGraphRetrievalBenchmarkRun(db, scope),
		listGraphRetrievalBenchmarkResults(db, { ...scope, limit: 2000 }),
	]);
	if (!run) throw createError(ErrorCodes.NOT_FOUND, "Benchmark run not found");
	const archive =
		run.status === "completed"
			? await readArchive(db, bucket, {
					organizationId: scope.organizationId,
					policy: "benchmark",
					sourceId: run.id,
				})
			: null;
	if (!archive) return { run, results, index: null };

	const evidence = BenchmarkEvidence.parse(archive.evidence);
	if (
		evidence.length !== run.caseCount ||
		evidence.length !== results.length ||
		results.some(
			(row, i) =>
				row.id !== evidence[i]?.id || row.caseId !== evidence[i]?.caseId,
		)
	) {
		throw new Error("Graph benchmark archive result linkage mismatch");
	}
	return {
		run,
		results: results.map((row, i) => ({ ...row, ...evidence[i] })),
		index: archive.index,
	};
}

async function readGraduationEvidence(
	db: DbClient,
	bucket: R2Bucket,
	row: GraphRetrievalGraduationEvaluation,
) {
	const archive = await readArchive(db, bucket, {
		organizationId: row.organizationId,
		policy: "graduation",
		sourceId: row.id,
	});
	return archive
		? {
				evaluation: { ...row, ...GraduationEvidence.parse(archive.evidence) },
				index: archive.index,
			}
		: { evaluation: row, index: null };
}

export async function resolveGraphGraduationEvaluation(
	db: DbClient,
	bucket: R2Bucket,
	row: GraphRetrievalGraduationEvaluation,
) {
	return (await readGraduationEvidence(db, bucket, row)).evaluation;
}

export async function archiveGraphRetrievalEvidence(
	db: DbClient,
	bucket: R2Bucket,
	scope: GraphRetrievalArchiveScope,
) {
	let evidence: unknown;
	if (scope.policy === "benchmark") {
		const { run, results, index } = await readGraphBenchmarkRun(db, bucket, {
			organizationId: scope.organizationId,
			runId: scope.sourceId,
		});
		if (index) return index;
		if (run.status !== "completed" || run.caseCount !== results.length) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Archive requires a complete benchmark run and all its results",
			);
		}
		evidence = BenchmarkEvidence.parse(results);
	} else {
		const row = await getGraphRetrievalGraduationEvaluation(db, {
			organizationId: scope.organizationId,
			evaluationId: scope.sourceId,
		});
		if (!row)
			throw createError(
				ErrorCodes.NOT_FOUND,
				"Graduation evaluation not found",
			);
		const { evaluation, index } = await readGraduationEvidence(db, bucket, row);
		if (index) return index;
		evidence = GraduationEvidence.parse(evaluation);
	}

	const body = new TextEncoder().encode(
		stableStringify({ ...scope, evidence }),
	);
	const bytes = body.byteLength;
	if (bytes > MAX_ARCHIVE_BYTES) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Graph retrieval evidence exceeds the archive limit",
		);
	}
	const sha256 = await sha256Hex(body);
	const index = { ...scope, sha256, bytes };
	const key = archiveKey(scope, sha256);
	await organizationStorageWrite(scope.organizationId, "r2", async () => {
		await bucket.put(key, body, {
			onlyIf: { etagDoesNotMatch: "*" },
			httpMetadata: { contentType: "application/json" },
		});
		await readVerifiedObject(bucket, key, sha256, bytes);
		if (!(await publishGraphRetrievalEvidenceArchive(db, index))) {
			throw createError(
				ErrorCodes.CONFLICT,
				"A different graph retrieval archive was already published",
			);
		}
	});
	return index;
}
