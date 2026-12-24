import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { eq, getColumns, sql } from "drizzle-orm";
import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import { coreStore } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import { d1RetentionPolicies as archivePolicies } from "../schema/d1-retention";
import { d1RetentionPolicies as corePolicies } from "../schema-pg/core";
import {
	type D1RetentionCutoff,
	type D1RetentionPolicyCutoff,
	isD1RetentionExpired,
} from "./d1-retention";
import {
	D1_RETENTION_SAMPLE_ROWS,
	type D1RetentionTableSpec,
} from "./d1-retention-tables";
import { hasD1RetentionExpiredRows } from "./d1-retention-rows";

export interface D1RetentionBacklogEstimate {
	/** Oldest row's stored timestamp, if any rows exist. */
	oldest: JsonValue;
	/** Estimated rows older than the cutoff (rowid span x sampled density). */
	eligibleRows: number;
	/** Mean stored bytes of the 50 oldest rows (column data, no index overhead). */
	avgRowBytes: number;
	/** eligibleRows x avgRowBytes. Index entries free roughly 20-40 % more. */
	eligibleBytes: number;
}

type D1RetentionPolicyBacklogEstimate = Omit<
	D1RetentionBacklogEstimate,
	"eligibleRows" | "eligibleBytes"
> & {
	eligibleRows: number | null;
	eligibleBytes: number | null;
};

async function rowAt(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	atOrAfterRowid: number,
): Promise<{ rowid: number; ts: JsonValue } | null> {
	const [row] = (await db.all(
		sql`SELECT rowid AS rowid_value, ${tableSpec.timestamp} AS ts FROM ${tableSpec.table} WHERE rowid >= ${atOrAfterRowid} ORDER BY rowid LIMIT 1`,
	)) as Array<{ rowid_value: number; ts: JsonValue }>;
	return row ? { rowid: Number(row.rowid_value), ts: row.ts } : null;
}

export class D1RetentionEstimateDeadlineError extends Error {}

/**
 * Estimate the expired backlog with a few dozen indexed point reads: binary
 * search the rowid where rows enter the keep window, sample density at the
 * old end, and average the stored bytes of the oldest rows. Never counts or
 * scans the table. The deadline is checked before each statement; an in-flight
 * read finishes before the next check.
 */
export function estimateD1RetentionBacklog(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	cutoff: D1RetentionCutoff,
	deadline?: number,
): Promise<D1RetentionBacklogEstimate>;

export function estimateD1RetentionBacklog(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	cutoff: D1RetentionPolicyCutoff,
	deadline?: number,
): Promise<D1RetentionPolicyBacklogEstimate>;

export async function estimateD1RetentionBacklog(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	cutoff: D1RetentionPolicyCutoff,
	deadline = Number.POSITIVE_INFINITY,
): Promise<D1RetentionPolicyBacklogEstimate> {
	const checkDeadline = () => {
		if (Date.now() >= deadline)
			throw new D1RetentionEstimateDeadlineError(
				"retention estimate time budget exhausted",
			);
	};
	checkDeadline();
	// Mixed action windows have no monotonic rowid boundary. The indexed
	// probe can prove zero; a positive backlog stays unknown without a count.
	if (typeof cutoff === "object" || coreStore(db) === "postgres") {
		const hasExpired = await hasD1RetentionExpiredRows(db, tableSpec, cutoff);
		return {
			oldest: null,
			eligibleRows: hasExpired ? null : 0,
			avgRowBytes: 0,
			eligibleBytes: hasExpired ? null : 0,
		};
	}
	const [bounds] = (await db.all(
		sql`SELECT (SELECT min(rowid) FROM ${tableSpec.table}) AS lo, (SELECT max(rowid) FROM ${tableSpec.table}) AS hi`,
	)) as Array<{ lo: number | null; hi: number | null }>;
	const lo = bounds?.lo ?? null;
	const hi = bounds?.hi ?? null;
	if (lo === null || hi === null) {
		return { oldest: null, eligibleRows: 0, avgRowBytes: 0, eligibleBytes: 0 };
	}
	checkDeadline();
	const first = await rowAt(db, tableSpec, lo);
	if (!first || !isD1RetentionExpired(tableSpec, first.ts, cutoff)) {
		return {
			oldest: first?.ts ?? null,
			eligibleRows: 0,
			avgRowBytes: 0,
			eligibleBytes: 0,
		};
	}
	// Smallest rowid whose row is inside the keep window (hi + 1 if none).
	// Invariant: every row below `left` is expired; no row at or after `right`
	// is expired.
	let left = first.rowid + 1;
	let right = hi + 1;
	for (let probe = 0; probe < 64 && left < right; probe++) {
		const mid = Math.floor((left + right) / 2);
		checkDeadline();
		const row = await rowAt(db, tableSpec, mid);
		if (!row || row.rowid >= right) {
			right = mid;
		} else if (isD1RetentionExpired(tableSpec, row.ts, cutoff)) {
			left = row.rowid + 1;
		} else {
			right = row.rowid;
		}
	}
	const boundary = left;
	const span = Math.max(0, boundary - lo);
	const window = Math.min(span, 1000);
	checkDeadline();
	const [density] = (await db.all(
		sql`SELECT count(*) AS n FROM ${tableSpec.table} WHERE rowid >= ${lo} AND rowid < ${lo + window}`,
	)) as Array<{ n: number }>;
	const live = window > 0 ? Number(density?.n ?? 0) / window : 0;
	const columnNames = Object.values(getColumns(tableSpec.table)).map(
		(column) => (column as AnySQLiteColumn).name,
	);
	const lengthExpression = sql.join(
		columnNames.map(
			(name) => sql`coalesce(length(CAST(${sql.identifier(name)} AS BLOB)), 0)`,
		),
		sql` + `,
	);
	checkDeadline();
	const [sample] = (await db.all(
		sql`SELECT avg(row_bytes) AS avg_bytes FROM (SELECT ${lengthExpression} AS row_bytes FROM ${tableSpec.table} ORDER BY rowid LIMIT ${D1_RETENTION_SAMPLE_ROWS})`,
	)) as Array<{ avg_bytes: number | null }>;
	const avgRowBytes = Math.round(Number(sample?.avg_bytes ?? 0));
	const eligibleRows = Math.round(span * live);
	return {
		oldest: first.ts,
		eligibleRows,
		avgRowBytes,
		eligibleBytes: eligibleRows * avgRowBytes,
	};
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
	// An archive replay writes its report back to the source store.
	const d1RetentionPolicies =
		coreStore(db) === "postgres" ? corePolicies : archivePolicies;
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
