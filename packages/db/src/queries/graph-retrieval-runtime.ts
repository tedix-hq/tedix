import {
	graphProjectionReadiness,
	graphRetrievalBenchmarkCases,
	graphRetrievalBenchmarkRuns,
	graphRetrievalGraduationEvaluations,
	memoryEdges,
	memoryFacts,
} from "../schema-pg/tables/memory";
import { and, desc, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbClient } from "../client";

export async function getGraphProjectionReadinessSnapshot(
	db: DbClient,
	organizationId: string,
) {
	const [row] = await db
		.select()
		.from(graphProjectionReadiness)
		.where(eq(graphProjectionReadiness.organizationId, organizationId))
		.limit(1);
	return row ?? null;
}

export async function getGraphRetrievalBenchmarkCaseById(
	db: DbClient,
	input: { organizationId: string; caseId: string },
) {
	const [row] = await db
		.select()
		.from(graphRetrievalBenchmarkCases)
		.where(
			and(
				eq(graphRetrievalBenchmarkCases.organizationId, input.organizationId),
				eq(graphRetrievalBenchmarkCases.id, input.caseId),
			),
		)
		.limit(1);
	return row ?? null;
}

export async function listCanonicalBenchmarkFacts(
	db: DbClient,
	input: { organizationId: string; factIds: string[] },
) {
	if (input.factIds.length === 0) return [];
	return db
		.select({
			id: memoryFacts.id,
			organizationId: memoryFacts.organizationId,
			validFrom: memoryFacts.validFrom,
			validTo: memoryFacts.validTo,
			archivedAt: memoryFacts.archivedAt,
		})
		.from(memoryFacts)
		.where(
			and(
				eq(memoryFacts.organizationId, input.organizationId),
				sql`${memoryFacts.id} = ANY(${sql.param(input.factIds)}::text[])`,
			),
		);
}

export async function listCanonicalBenchmarkEdges(
	db: DbClient,
	input: { organizationId: string; sourceFactIds: string[] },
) {
	if (input.sourceFactIds.length === 0) return [];
	const sourceFacts = alias(memoryFacts, "benchmark_source_facts");
	const targetFacts = alias(memoryFacts, "benchmark_target_facts");
	return db
		.select({
			sourceFactId: memoryEdges.sourceFactId,
			targetFactId: memoryEdges.targetFactId,
			relationType: memoryEdges.relationType,
		})
		.from(memoryEdges)
		.innerJoin(
			sourceFacts,
			and(
				eq(sourceFacts.id, memoryEdges.sourceFactId),
				eq(sourceFacts.organizationId, input.organizationId),
			),
		)
		.innerJoin(
			targetFacts,
			and(
				eq(targetFacts.id, memoryEdges.targetFactId),
				eq(targetFacts.organizationId, input.organizationId),
			),
		)
		.where(
			sql`${memoryEdges.sourceFactId} = ANY(${sql.param(input.sourceFactIds)}::text[])`,
		);
}

export async function getLatestGraphRetrievalPairEvaluation(
	db: DbClient,
	input: { organizationId: string; pairedRunKey: string },
) {
	const [graphRun] = await db
		.select({ id: graphRetrievalBenchmarkRuns.id })
		.from(graphRetrievalBenchmarkRuns)
		.where(
			and(
				eq(graphRetrievalBenchmarkRuns.organizationId, input.organizationId),
				eq(graphRetrievalBenchmarkRuns.pairedRunKey, input.pairedRunKey),
				eq(graphRetrievalBenchmarkRuns.variant, "graph"),
			),
		)
		.limit(1);
	if (!graphRun) return null;
	const [evaluation] = await db
		.select()
		.from(graphRetrievalGraduationEvaluations)
		.where(
			and(
				eq(
					graphRetrievalGraduationEvaluations.organizationId,
					input.organizationId,
				),
				eq(graphRetrievalGraduationEvaluations.graphRunId, graphRun.id),
			),
		)
		.orderBy(
			desc(graphRetrievalGraduationEvaluations.evaluatedAt),
			desc(graphRetrievalGraduationEvaluations.id),
		)
		.limit(1);
	return evaluation ?? null;
}
