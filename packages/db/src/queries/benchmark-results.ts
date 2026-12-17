import { coreTable } from "../core-store/client";
import { and, eq } from "drizzle-orm";
import type { DbClient } from "../client";
import {
	type GraphBenchmarkCaseMetrics,
	type GraphBenchmarkClaimSupport,
	type GraphBenchmarkEdge,
	type GraphBenchmarkPath,
	type GraphRetrievalBenchmarkResult,
	graphRetrievalBenchmarkResults as schemaGraphRetrievalBenchmarkResults,
} from "../schema/graph-retrieval-benchmarks";
import { GraphRetrievalBenchmarkError } from "./benchmark-suites";

export async function recordGraphRetrievalBenchmarkResult(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		runId: string;
		caseId: string;
		origin: "manual" | "builtin";
		retrievedFactIds: string[];
		returnedEdges?: GraphBenchmarkEdge[];
		returnedPaths?: GraphBenchmarkPath[];
		answer?: string | null;
		citedFactIds?: string[];
		claimSupport?: GraphBenchmarkClaimSupport[];
		metrics: GraphBenchmarkCaseMetrics;
		inputTokens: number;
		outputTokens: number;
		latencyMs: number;
		costUsd: number;
		passed: boolean;
		failureReasons?: string[];
		traceArtifactUri?: string | null;
		createdAt: string;
	},
): Promise<GraphRetrievalBenchmarkResult> {
	const graphRetrievalBenchmarkResults = coreTable(
		db,
		schemaGraphRetrievalBenchmarkResults,
	);
	const [created] = await db
		.insert(graphRetrievalBenchmarkResults)
		.values({
			...input,
			returnedEdges: input.returnedEdges ?? [],
			returnedPaths: input.returnedPaths ?? [],
			answer: input.answer ?? null,
			citedFactIds: input.citedFactIds ?? [],
			claimSupport: input.claimSupport ?? [],
			failureReasons: input.failureReasons ?? [],
			traceArtifactUri: input.traceArtifactUri ?? null,
		})
		.onConflictDoNothing()
		.returning();
	if (created) return created;
	const [existing] = await db
		.select()
		.from(graphRetrievalBenchmarkResults)
		.where(
			and(
				eq(graphRetrievalBenchmarkResults.runId, input.runId),
				eq(graphRetrievalBenchmarkResults.caseId, input.caseId),
			),
		)
		.limit(1);
	if (existing?.id === input.id && existing.origin === input.origin) {
		return existing;
	}
	throw new GraphRetrievalBenchmarkError(
		"case_conflict",
		"Run already has an immutable result for this case",
	);
}

export async function listGraphRetrievalBenchmarkResults(
	db: DbClient,
	input: { organizationId: string; runId: string; limit?: number },
): Promise<GraphRetrievalBenchmarkResult[]> {
	const graphRetrievalBenchmarkResults = coreTable(
		db,
		schemaGraphRetrievalBenchmarkResults,
	);
	return db
		.select()
		.from(graphRetrievalBenchmarkResults)
		.where(
			and(
				eq(graphRetrievalBenchmarkResults.organizationId, input.organizationId),
				eq(graphRetrievalBenchmarkResults.runId, input.runId),
			),
		)
		.orderBy(graphRetrievalBenchmarkResults.caseId)
		.limit(Math.max(1, Math.min(2000, Math.trunc(input.limit ?? 1000))));
}
