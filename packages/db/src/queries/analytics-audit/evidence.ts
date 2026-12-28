import {
	tediRationaleRecords,
	tediRuntimeEvents,
} from "../../schema-pg/tables/tedis";
import { and, asc, eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { pgTextArray } from "../../core-store/pg-sql";
import type {
	AnalyticsRationaleEvidenceRow,
	AnalyticsRuntimeTraceEvidenceRow,
} from "./rows";

export async function listAnalyticsRuntimeTraceEvidence(
	db: DbClient,
	input: { organizationId: string; traceIds: string[]; limit?: number },
): Promise<AnalyticsRuntimeTraceEvidenceRow[]> {
	if (!input.traceIds.length) return [];
	return db
		.select({
			traceId: tediRuntimeEvents.traceId,
			kind: tediRuntimeEvents.kind,
			createdAt: tediRuntimeEvents.createdAt,
			runtimeBackend: tediRuntimeEvents.runtimeBackend,
			payload: sql<unknown>`${tediRuntimeEvents.payload}`.as("payload"),
		})
		.from(tediRuntimeEvents)
		.where(
			and(
				eq(tediRuntimeEvents.organizationId, input.organizationId),
				sql`${tediRuntimeEvents.traceId} = ANY(${pgTextArray([...new Set(input.traceIds)])}::text[])`,
			),
		)
		.orderBy(asc(tediRuntimeEvents.createdAt))
		.limit(input.limit ?? 2000);
}

export async function listAnalyticsRationaleEvidence(
	db: DbClient,
	input: { organizationId: string; decisionIds: string[] },
): Promise<AnalyticsRationaleEvidenceRow[]> {
	if (!input.decisionIds.length) return [];
	return db
		.select({
			id: tediRationaleRecords.id,
			category: tediRationaleRecords.category,
			outcomeStatus: tediRationaleRecords.outcomeStatus,
			confidence: tediRationaleRecords.confidence,
			evidence: sql<unknown>`${tediRationaleRecords.evidence}`.as("evidence"),
			createdAt: tediRationaleRecords.createdAt,
			completedAt: tediRationaleRecords.completedAt,
		})
		.from(tediRationaleRecords)
		.where(
			and(
				eq(tediRationaleRecords.orgId, input.organizationId),
				sql`${tediRationaleRecords.id} = ANY(${pgTextArray([...new Set(input.decisionIds)])}::text[])`,
			),
		);
}
