import { and, asc, gt, isNull, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { coreTable } from "../core-store/client";
import { coreStore, type CoreStore } from "../core-store/dialect";
import { tedis as schemaTedis } from "../schema/tedis";
import {
	D1_RETENTION_TABLES,
	d1RetentionEffectiveKeepDays,
	d1RetentionPolicyCutoff,
	listActiveD1RetentionPolicies,
} from "./d1-retention";
import {
	D1RetentionEstimateDeadlineError,
	estimateD1RetentionBacklog,
} from "./d1-retention-estimate";

export interface RetentionBacklogReportRow {
	table: string;
	store: CoreStore;
	/** "active" when a retention policy row runs on the table. */
	policy: "active" | "none";
	keepDays: number;
	/**
	 * D1: the rowid span, an upper bound on stored rows. Postgres: the
	 * planner's row estimate across the table and its partitions.
	 */
	estimatedRows: number | null;
	/** Rows older than the keep window; null when only "some" is known. */
	eligibleRows: number | null;
	/** UTC day of the oldest stored row, D1 only. */
	oldestDay: string | null;
	/** Set when this table could not be read; the other tables still report. */
	error?: "read_failed";
}

async function estimatedTableRows(
	db: DbQueryClient,
	tableName: string,
	table: (typeof D1_RETENTION_TABLES)[string]["table"],
): Promise<number | null> {
	if (coreStore(db) === "postgres") {
		const [row] =
			(await db.all(sql`SELECT coalesce(sum(greatest(c.reltuples, 0)), 0) AS estimated_rows
			FROM pg_class c
			WHERE c.oid = to_regclass(${tableName})
				OR c.oid IN (SELECT i.inhrelid FROM pg_inherits i WHERE i.inhparent = to_regclass(${tableName}))`)) as Array<{
				estimated_rows: number | string | null;
			}>;
		const value = Number(row?.estimated_rows ?? Number.NaN);
		return Number.isFinite(value) ? Math.round(value) : null;
	}
	const [row] = (await db.all(
		sql`SELECT (SELECT max(rowid) FROM ${table}) - (SELECT min(rowid) FROM ${table}) + 1 AS estimated_rows`,
	)) as Array<{ estimated_rows: number | null }>;
	return row?.estimated_rows == null ? 0 : Number(row.estimated_rows);
}

function utcDay(value: unknown): string | null {
	if (typeof value === "number" && Number.isFinite(value))
		return new Date(value * 1000).toISOString().slice(0, 10);
	if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value))
		return value.slice(0, 10);
	return null;
}

/**
 * Stored and expired row estimates for every retention-engine table, from
 * indexed probes and planner statistics. Never counts or scans a table. Stops
 * at the deadline and reports which tables it reached.
 */
export async function readRetentionBacklogReport(
	db: DbQueryClient,
	input: { now: Date; deadline: number },
): Promise<{ rows: RetentionBacklogReportRow[]; complete: boolean }> {
	const policies = new Map(
		(await listActiveD1RetentionPolicies(db)).map((policy) => [
			policy.tableName,
			policy,
		]),
	);
	const store = coreStore(db);
	const rows: RetentionBacklogReportRow[] = [];
	for (const tableSpec of Object.values(D1_RETENTION_TABLES)) {
		if (Date.now() >= input.deadline) return { rows, complete: false };
		const policy = policies.get(tableSpec.tableName);
		const keepDays = d1RetentionEffectiveKeepDays(tableSpec, {
			keepDays: policy?.keepDays ?? tableSpec.minKeepDays,
		});
		const base = {
			table: tableSpec.tableName,
			store,
			policy: policy ? ("active" as const) : ("none" as const),
			keepDays,
		};
		try {
			const estimate = await estimateD1RetentionBacklog(
				db,
				tableSpec,
				d1RetentionPolicyCutoff(tableSpec, input.now, { keepDays }),
				input.deadline,
			);
			rows.push({
				...base,
				estimatedRows: await estimatedTableRows(
					db,
					tableSpec.tableName,
					tableSpec.table,
				),
				eligibleRows: estimate.eligibleRows,
				oldestDay: utcDay(estimate.oldest),
			});
		} catch (error) {
			if (error instanceof D1RetentionEstimateDeadlineError)
				return { rows, complete: false };
			rows.push({
				...base,
				estimatedRows: null,
				eligibleRows: null,
				oldestDay: null,
				error: "read_failed",
			});
		}
	}
	return { rows, complete: true };
}

/**
 * One page of live tedis across every organization, in id order, with only
 * the fields that address their runtime object. For platform reports that
 * inspect runtime storage; it returns no tedi content.
 */
export async function listTediRuntimeTargetsPage(
	db: DbQueryClient,
	input: { afterId?: string; limit: number },
): Promise<Array<{ id: string; slug: string }>> {
	const tedis = coreTable(db, schemaTedis);
	return db
		.select({ id: tedis.id, slug: tedis.slug })
		.from(tedis)
		.where(
			and(
				isNull(tedis.retiredAt),
				input.afterId ? gt(tedis.id, input.afterId) : undefined,
			),
		)
		.orderBy(asc(tedis.id))
		.limit(input.limit);
}
