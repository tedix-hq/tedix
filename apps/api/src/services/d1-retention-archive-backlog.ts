import { coreStore } from "@tedix/db/core-store/dialect";
import {
	type D1RetentionPolicyCutoff,
	d1RetentionPolicyCutoff,
	d1RetentionPolicyProblem,
} from "@tedix/db/queries/d1-retention";
import {
	type D1RetentionTableSpec,
	getD1RetentionTableSpec,
} from "@tedix/db/queries/d1-retention-tables";
import {
	type D1RetentionCursor,
	hasD1RetentionExpiredRows,
} from "@tedix/db/queries/d1-retention-rows";
import {
	D1RetentionEstimateDeadlineError,
	estimateD1RetentionBacklog,
} from "@tedix/db/queries/d1-retention-estimate";
import { isPgPartitionedTable } from "@tedix/db/queries/d1-retention-partitions";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { D1RetentionPolicyRow } from "@tedix/db/schema/d1-retention";
import {
	getRetentionPartitionSpec,
	type RetentionPartitionSpec,
} from "@tedix/db/schema-pg/retention-partitions";
import { errorText, withOverloadBackoff } from "./d1-retention-archive-chunks";

/** Wall time per step, summed over a run's pages. */
interface D1RetentionTimings {
	/** Waiting for a page; most reads overlap the previous page's work. */
	readMs: number;
	/** Logs copy and its read-back. */
	copyMs: number;
	archiveMs: number;
	deleteMs: number;
	estimateMs: number;
	pages: number;
}

export interface D1RetentionTableResult {
	tableName: string;
	mode: D1RetentionPolicyRow["mode"];
	problem: string | null;
	/** Approximate backlog; null when no estimate completed this run. */
	eligibleRows: number | null;
	eligibleBytes: number | null;
	archivedRows: number;
	referencedRows: number;
	/** Rows removed from core after a matching logs or partition archive copy. */
	movedRows: number;
	/**
	 * Rows whose logs-database id already held a different version. The logs
	 * copy is never rewritten; the source version went to R2 before the main
	 * row was deleted, so both survive.
	 */
	conflictedRows: number;
	deletedRows: number;
	/** Rows read and copied but not deleted: changed or pinned since the read. */
	skippedRows: number;
	objects: number;
	/** Last raw row processed; null restarts a completed sweep. */
	scanAfter: D1RetentionCursor | null;
	stoppedBy: "done" | "row_cap" | "time_budget" | "error" | "skipped";
	error?: string;
	/** First few conflicts with their differing columns, for repair evidence. */
	conflicts: { id: string; columns: string[] }[];
	/** Monthly Postgres partitions dropped after verified Parquet archival. */
	droppedPartitions?: string[];
	copyReceiptGroups?: number;
	timings: D1RetentionTimings;
}

export function emptyResult(
	policy: D1RetentionPolicyRow,
): D1RetentionTableResult {
	return {
		tableName: policy.tableName,
		mode: policy.mode,
		problem: null,
		eligibleRows: null,
		eligibleBytes: null,
		archivedRows: 0,
		referencedRows: 0,
		movedRows: 0,
		conflictedRows: 0,
		deletedRows: 0,
		skippedRows: 0,
		objects: 0,
		scanAfter: null,
		stoppedBy: "skipped",
		conflicts: [],
		timings: {
			readMs: 0,
			copyMs: 0,
			archiveMs: 0,
			deleteMs: 0,
			estimateMs: 0,
			pages: 0,
		},
	};
}

export async function timed<T>(
	timings: D1RetentionTimings,
	step: Exclude<keyof D1RetentionTimings, "pages">,
	run: () => Promise<T>,
): Promise<T> {
	const started = Date.now();
	try {
		return await run();
	} finally {
		timings[step] += Date.now() - started;
	}
}

export async function estimateBacklog(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	cutoff: D1RetentionPolicyCutoff,
	result: D1RetentionTableResult,
	deadline: number,
): Promise<void> {
	try {
		const estimate = await timed(result.timings, "estimateMs", () =>
			estimateD1RetentionBacklog(db, tableSpec, cutoff, deadline),
		);
		result.eligibleRows = estimate.eligibleRows;
		result.eligibleBytes = estimate.eligibleBytes;
	} catch (error) {
		if (error instanceof D1RetentionEstimateDeadlineError) {
			if (result.mode === "dry_run") result.stoppedBy = "time_budget";
			return;
		}
		if (result.mode === "dry_run") result.stoppedBy = "error";
		result.error ??= `estimate: ${errorText(error)}`;
	}
}

/**
 * One table's progress through a tick: its result and where its sweep starts,
 * or null when the head pass settled the table or the sweep must not run.
 */
export interface PolicyTurn {
	policy: D1RetentionPolicyRow;
	result: D1RetentionTableResult;
	sweepFrom: D1RetentionCursor | null;
	/** Non-null when this table uses Postgres monthly partition archival + DROP. */
	pgPartitionSpec?: RetentionPartitionSpec;
}

/** Check prerequisites and probe age before allocating processing time. */
export async function preparePolicyTurn(
	db: DbQueryClient,
	logsDb: DbQueryClient | undefined,
	bucket: R2Bucket | undefined,
	policy: D1RetentionPolicyRow,
	now: Date,
	deadline: number,
): Promise<PolicyTurn> {
	const result = emptyResult(policy);
	const turn: PolicyTurn = { policy, result, sweepFrom: null };
	result.problem = d1RetentionPolicyProblem(policy);
	const tableSpec = getD1RetentionTableSpec(policy.tableName);
	if (result.problem || !tableSpec) return turn;
	const partSpec =
		coreStore(db) === "postgres"
			? getRetentionPartitionSpec(policy.tableName)
			: null;
	const isPgPartitioned =
		partSpec !== null && (await isPgPartitionedTable(db, policy.tableName));
	if (isPgPartitioned) {
		turn.pgPartitionSpec = partSpec;
		const archives = policy.mode === "move_to_logs_db";
		if (archives && !bucket) {
			result.problem = "archive_bucket_missing";
			return turn;
		}
		result.stoppedBy = "done";
		if (Date.now() >= deadline) {
			result.stoppedBy = "time_budget";
			return turn;
		}
		return turn;
	}
	const archives =
		policy.mode === "move_to_logs_db" || policy.mode === "copy_to_logs_db";
	if (archives && !bucket) {
		result.problem = "archive_bucket_missing";
		return turn;
	}
	if (archives && !logsDb) {
		result.problem = "logs_db_missing";
		return turn;
	}
	result.stoppedBy = "done";
	if (Date.now() >= deadline) {
		result.stoppedBy = "time_budget";
		return turn;
	}
	const cutoff = d1RetentionPolicyCutoff(tableSpec, now, policy);
	const hasExpired = await timed(result.timings, "readMs", () =>
		withOverloadBackoff(
			() => hasD1RetentionExpiredRows(db, tableSpec, cutoff),
			deadline,
		),
	);
	if (!hasExpired) {
		result.eligibleRows = 0;
		result.eligibleBytes = 0;
		return turn;
	}
	const previous = policy.lastReport?.scanAfter;
	if (
		previous &&
		(policy.mode !== "copy_to_logs_db" ||
			policy.lastReport?.mode === policy.mode) &&
		typeof previous === "object" &&
		!Array.isArray(previous) &&
		(typeof previous.timestamp === "string" ||
			typeof previous.timestamp === "number") &&
		typeof previous.id === "string"
	) {
		result.scanAfter = { timestamp: previous.timestamp, id: previous.id };
	}
	return turn;
}
