import { and, asc, eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { anyIds } from "../../core-store/dialect";
import { tediRationaleRecords as d1TediRationaleRecords } from "../../schema/rationale-records";
import { tediRuntimeEvents as d1TediRuntimeEvents } from "../../schema/runtime-event-ledgers";
import type {
	AnalyticsRationaleEvidenceRow,
	AnalyticsRuntimeTraceEvidenceRow,
} from "./rows";

export async function listAnalyticsRuntimeTraceEvidence(
	db: DbClient,
	input: { organizationId: string; traceIds: string[]; limit?: number },
): Promise<AnalyticsRuntimeTraceEvidenceRow[]> {
	if (!input.traceIds.length) return [];
	const tediRuntimeEvents = coreTable(db, d1TediRuntimeEvents);
	return db
		.select({
			traceId: tediRuntimeEvents.traceId,
			kind: tediRuntimeEvents.kind,
			createdAt: tediRuntimeEvents.createdAt,
			runtimeBackend: tediRuntimeEvents.runtimeBackend,
			// Driver-native JSON: text on D1, decoded JSONB on Postgres.
			payload: sql<unknown>`${tediRuntimeEvents.payload}`.as("payload"),
		})
		.from(tediRuntimeEvents)
		.where(
			and(
				eq(tediRuntimeEvents.organizationId, input.organizationId),
				anyIds(db, tediRuntimeEvents.traceId, [...new Set(input.traceIds)]),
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
	const tediRationaleRecords = coreTable(db, d1TediRationaleRecords);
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
				anyIds(db, tediRationaleRecords.id, [...new Set(input.decisionIds)]),
			),
		);
}
