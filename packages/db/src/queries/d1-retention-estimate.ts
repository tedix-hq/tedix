import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { d1RetentionPolicies } from "../schema-pg/tables/platform";
import type { D1RetentionPolicyCutoff } from "./d1-retention";
import type { D1RetentionTableSpec } from "./d1-retention-tables";
import { hasD1RetentionExpiredRows } from "./d1-retention-rows";

export class D1RetentionEstimateDeadlineError extends Error {}

/**
 * Rows older than the cutoff: 0 when an indexed probe finds none, else null.
 * Never counts or scans the table, so a positive backlog stays unknown.
 */
export async function estimateD1RetentionBacklog(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	cutoff: D1RetentionPolicyCutoff,
	deadline = Number.POSITIVE_INFINITY,
): Promise<0 | null> {
	if (Date.now() >= deadline)
		throw new D1RetentionEstimateDeadlineError(
			"retention estimate time budget exhausted",
		);
	return (await hasD1RetentionExpiredRows(db, tableSpec, cutoff)) ? null : 0;
}

export interface D1RetentionRunRecord {
	tableName: string;
	ranAt: string;
	report: Record<string, JsonValue>;
	archivedRows: number;
	deletedRows: number;
}

export async function recordD1RetentionRun(
	db: DbQueryClient,
	record: D1RetentionRunRecord,
): Promise<void> {
	await db
		.update(d1RetentionPolicies)
		.set({
			lastRunAt: record.ranAt,
			lastReport: record.report,
			archivedRowsTotal: sql`${d1RetentionPolicies.archivedRowsTotal} + ${record.archivedRows}`,
			deletedRowsTotal: sql`${d1RetentionPolicies.deletedRowsTotal} + ${record.deletedRows}`,
			updatedAt: record.ranAt,
		})
		.where(eq(d1RetentionPolicies.tableName, record.tableName));
}
