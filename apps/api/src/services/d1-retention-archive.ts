/**
 * Archive-then-delete and move-to-logs retention for append-only ledgers in
 * the core store, driven by `d1_retention_policies` rows (no row =
 * untouched).
 *
 * Each table walks expired rows in timestamp/primary-key order, using the
 * same cursor on Postgres and D1. A saved sweep advances past pinned rows;
 * a short head pass on every tick reconsiders rows unpinned behind it.
 * Each page is copied, verified and archived before its guarded delete.
 *
 * `move_to_logs_db` adds a step in front of the archive: the page is copied
 * into the logs database with insert-or-ignore, read back in the same batch
 * and compared column by column with the rows read from the main database.
 * A row with no logs copy fails the run before anything is archived or
 * deleted. A row whose logs id already holds a different version is a
 * conflict: the logs copy is never rewritten, the source version still goes
 * to R2, and only then is the main row removed. A crash anywhere leaves the
 * main rows in place; the next tick repeats the copy (a no-op for rows
 * already there), the check, the archive and the delete. Reads, copies and
 * deletes back off on D1 `overloaded` errors before the run gives up.
 */

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	d1RetentionEffectiveKeepDays,
	d1RetentionPolicyCutoff,
	listActiveD1RetentionPolicies,
	MCP_TELEMETRY_KEEP_DAYS,
} from "@tedix/db/queries/d1-retention";
import { getD1RetentionTableSpec } from "@tedix/db/queries/d1-retention-tables";
import { type D1RetentionCursor } from "@tedix/db/queries/d1-retention-rows";
import { recordD1RetentionRun } from "@tedix/db/queries/d1-retention-estimate";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { D1RetentionPolicyRow } from "@tedix/db/schema/d1-retention";
import {
	type D1RetentionTableResult,
	emptyResult,
	estimateBacklog,
	type PolicyTurn,
	preparePolicyTurn,
} from "./d1-retention-archive-backlog";
import { errorText } from "./d1-retention-archive-chunks";
import {
	movePages,
	type RetentionCopyReceipt,
	runPgPartitionTurn,
} from "./pg-retention-partition";

/**
 * Shared by policies with expired candidates (leftovers flow to later
 * tables). Each 15-minute tick has to move a few 500-row artifact pages, each
 * costing a few seconds of reads, copies and R2 writes, or the main database
 * grows faster than retention drains it.
 */
const DEFAULT_TIME_BUDGET_MS = 60_000;

/**
 * Pause after each moved page (500 rows: logs copy, R2 write, one main
 * delete). Back-to-back pages overloaded main D1 for live reads (7429) on
 * 20 Nov 2026; 300 ms raised live "Database temporarily unavailable" 503s
 * to ~35 a minute during runs on 21 Nov 2026.
 */
export const D1_RETENTION_PAGE_PAUSE_MS = 1000;

export interface D1RetentionRunResult {
	tables: D1RetentionTableResult[];
	archivedRows: number;
	movedRows: number;
	conflictedRows: number;
	deletedRows: number;
	eligibleBytes: number | null;
}

function reportFor(
	result: D1RetentionTableResult,
	policy: D1RetentionPolicyRow,
): Record<string, JsonValue> {
	const tableSpec = getD1RetentionTableSpec(policy.tableName);
	const keepDays = tableSpec
		? d1RetentionEffectiveKeepDays(tableSpec, policy)
		: policy.keepDays;
	return {
		mode: result.mode,
		/** The window the run used; `keepDaysRow` when the row sat below the floor. */
		keepDays,
		...(policy.tableName === "audit_events"
			? { telemetryKeepDays: MCP_TELEMETRY_KEEP_DAYS }
			: {}),
		...(keepDays !== policy.keepDays ? { keepDaysRow: policy.keepDays } : {}),
		problem: result.problem,
		eligibleRows: result.eligibleRows,
		eligibleBytes: result.eligibleBytes,
		archivedRows: result.archivedRows,
		referencedRows: result.referencedRows,
		movedRows: result.movedRows,
		conflictedRows: result.conflictedRows,
		...(result.conflicts.length > 0 ? { conflicts: result.conflicts } : {}),
		...(result.droppedPartitions?.length
			? { droppedPartitions: result.droppedPartitions }
			: {}),
		deletedRows: result.deletedRows,
		skippedRows: result.skippedRows,
		objects: result.objects,
		scanAfter: result.scanAfter ? { ...result.scanAfter } : null,
		stoppedBy: result.stoppedBy,
		error: result.error ?? null,
		timings: { ...result.timings },
	};
}

/**
 * Probe every policy first; tables without expired candidates need no pages
 * or estimates. Run the others in two rounds: head passes (or dry-run
 * estimates) first, then sweeps past pinned rows. Each round
 * reserves an equal share of the remaining processing time for each table it
 * runs, and leftovers flow to later tables.
 * In-flight pages finish their safety fences even when their share expires.
 * Dry runs estimate during their turn; optional estimates and report writes
 * follow all processing turns so diagnostics cannot consume another table's time.
 */
export async function runD1Retention(params: {
	db: DbQueryClient;
	/** The logs database; absent when the Worker has no `LOGS_DB` binding. */
	logsDb?: DbQueryClient;
	bucket?: R2Bucket;
	now: Date;
	/** Set only by the normal scheduled Worker path. */
	scheduledArchiveBuild?: string;
	timeBudgetMs?: number;
	observeCallCostPolicy?: (
		policy: D1RetentionPolicyRow | undefined,
	) => Promise<D1RetentionCursor | null | undefined>;
	/** Wait after each moved page; default `D1_RETENTION_PAGE_PAUSE_MS`. */
	pagePauseMs?: number;
	onCopyReceipt?: (receipt: RetentionCopyReceipt) => void;
}): Promise<D1RetentionRunResult> {
	const pagePauseMs = params.pagePauseMs ?? D1_RETENTION_PAGE_PAUSE_MS;
	let deadline = Date.now() + (params.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS);
	const policies = await listActiveD1RetentionPolicies(params.db);
	let observationAfter: D1RetentionCursor | null | undefined;
	if (params.observeCallCostPolicy) {
		const startedAt = Date.now();
		observationAfter = await params.observeCallCostPolicy(
			policies.find((policy) => policy.tableName === "tedi_call_costs"),
		);
		deadline += Date.now() - startedAt;
	}
	const shareOf = (remainingTables: number) => {
		if (remainingTables <= 1) return deadline;
		const startedAt = Date.now();
		return startedAt + Math.max(0, deadline - startedAt) / remainingTables;
	};
	const turns: PolicyTurn[] = [];
	for (const policy of policies) {
		try {
			turns.push(
				await preparePolicyTurn(
					params.db,
					params.logsDb,
					params.bucket,
					policy,
					params.now,
					deadline,
				),
			);
		} catch (error) {
			turns.push({
				policy,
				sweepFrom: null,
				result: {
					...emptyResult(policy),
					stoppedBy: "error",
					error: errorText(error),
				},
			});
		}
	}
	const processing = turns.filter(
		({ result }) => result.stoppedBy === "done" && result.eligibleRows !== 0,
	);
	for (const [index, turn] of processing.entries()) {
		const tableDeadline = shareOf(processing.length - index);
		if (turn.pgPartitionSpec) {
			await runPgPartitionTurn(
				params.db,
				params.bucket,
				turn,
				params.now,
				tableDeadline,
			);
		} else if (turn.policy.mode === "dry_run") {
			const tableSpec = getD1RetentionTableSpec(turn.policy.tableName)!;
			const cutoff = d1RetentionPolicyCutoff(
				tableSpec,
				params.now,
				turn.policy,
			);
			await estimateBacklog(
				params.db,
				tableSpec,
				cutoff,
				turn.result,
				tableDeadline,
			);
		} else {
			await movePages(
				params.db,
				params.logsDb,
				params.bucket,
				turn.policy,
				params.now,
				tableDeadline,
				turn,
				turn.policy.mode === "copy_to_logs_db" ? "sweep" : "head",
				pagePauseMs,
				params.scheduledArchiveBuild,
				params.onCopyReceipt,
			);
		}
	}
	const sweeping = turns.filter((turn) => turn.sweepFrom !== null);
	for (const [index, turn] of sweeping.entries()) {
		await movePages(
			params.db,
			params.logsDb,
			params.bucket,
			turn.policy,
			params.now,
			shareOf(sweeping.length - index),
			turn,
			"sweep",
			pagePauseMs,
			params.scheduledArchiveBuild,
			params.onCopyReceipt,
		);
	}
	const tables = turns.map((turn) => turn.result);
	for (const [index, policy] of policies.entries()) {
		const result = tables[index]!;
		const tableSpec = getD1RetentionTableSpec(policy.tableName);
		if (
			policy.mode !== "dry_run" &&
			policy.mode !== "copy_to_logs_db" &&
			result.eligibleRows !== 0 &&
			!result.problem &&
			tableSpec &&
			Date.now() < deadline
		) {
			const cutoff = d1RetentionPolicyCutoff(tableSpec, params.now, policy);
			await estimateBacklog(params.db, tableSpec, cutoff, result, deadline);
		}
		const report = reportFor(result, policy);
		if (policy.tableName === "tedi_call_costs") {
			const previous = policy.lastReport;
			if (observationAfter !== undefined) {
				report.callCostObservationAfter = observationAfter
					? { ...observationAfter }
					: null;
			} else if (
				previous?.mode === policy.mode &&
				(previous.keepDaysRow ?? previous.keepDays) === policy.keepDays &&
				previous.callCostObservationAfter !== undefined
			) {
				report.callCostObservationAfter = previous.callCostObservationAfter;
			}
		}
		await recordD1RetentionRun(params.db, {
			tableName: policy.tableName,
			ranAt: params.now.toISOString(),
			report,
			archivedRows: result.archivedRows,
			deletedRows: result.deletedRows,
		});
	}
	return {
		tables,
		archivedRows: tables.reduce((sum, t) => sum + t.archivedRows, 0),
		movedRows: tables.reduce((sum, t) => sum + t.movedRows, 0),
		conflictedRows: tables.reduce((sum, t) => sum + t.conflictedRows, 0),
		deletedRows: tables.reduce((sum, t) => sum + t.deletedRows, 0),
		eligibleBytes: tables.some((t) => t.eligibleBytes === null)
			? null
			: tables.reduce((sum, t) => sum + (t.eligibleBytes ?? 0), 0),
	};
}
