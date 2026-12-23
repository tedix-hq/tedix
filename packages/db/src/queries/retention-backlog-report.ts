import { and, asc, gt, isNull, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { coreTable } from "../core-store/client";
import { coreStore } from "../core-store/dialect";
import { tedis as schemaTedis } from "../schema/tedis";
import {
	d1RetentionEffectiveKeepDays,
	d1RetentionPolicyCutoff,
	listActiveD1RetentionPolicies,
} from "./d1-retention";
import { D1_RETENTION_TABLES } from "./d1-retention-tables";
import {
	D1RetentionEstimateDeadlineError,
	estimateD1RetentionBacklog,
} from "./d1-retention-estimate";
import type { RetentionBacklogReportRow } from "./production-reports";
import { estimatedTableRows, utcDay } from "./report-explain";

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
