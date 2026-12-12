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
import type { D1RetentionArchiveReceipt } from "@tedix/api-contract/schemas/d1-retention-archive";
import {
	type D1LogsCopyVerification,
	type D1RetentionPolicyCutoff,
	type D1RetentionCursor,
	d1RetentionCursor,
	d1RetentionRowId,
	type D1RetentionRow,
	type D1RetentionTableSpec,
	D1_RETENTION_PLATFORM_ARCHIVE_OWNER,
	D1_RETENTION_PAGE_ROWS,
	D1_RETENTION_TABLES,
	D1RetentionEstimateDeadlineError,
	acknowledgeSettledCallCostArchive,
	copyD1RetentionRowsToLogs,
	listSettledCallCostsToArchive,
	countPgRetentionPartitionRows,
	d1RetentionPolicyCutoff,
	MCP_TELEMETRY_KEEP_DAYS,
	d1RetentionEffectiveKeepDays,
	d1RetentionPolicyProblem,
	deleteD1RetentionRows,
	dropPgRetentionPartition,
	ensurePgRetentionPartitions,
	estimateD1RetentionBacklog,
	expandD1RetentionAuditRefs,
	filterD1RetentionReferencedRows,
	getD1RetentionTableSpec,
	groupD1RetentionArchiveRows,
	hasD1RetentionExpiredRows,
	hasPgRetentionPartitionGuardViolation,
	isD1RetentionExpired,
	isPgPartitionedTable,
	isPgRetentionPartitionExpired,
	listActiveD1RetentionPolicies,
	listPgRetentionPartitions,
	readD1RetentionPage,
	readPgRetentionPartitionPage,
	recordD1RetentionRun,
	upcomingRetentionMonths,
	verifyD1LogsCopy,
} from "@tedix/db/queries/d1-retention";
import { coreStore } from "@tedix/db/core-store/dialect";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { D1RetentionPolicyRow } from "@tedix/db/schema/d1-retention";
import {
	getRetentionPartitionSpec,
	type RetentionPartitionSpec,
} from "@tedix/db/schema-pg/retention-partitions";
import type { LogArchivePartition } from "@tedix/db/utils/log-archive";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { writeR2ParquetArchivePartition } from "./r2-log-archive";
import { fencedOrganizationBucket } from "./organization-storage-write";
import {
	archiveRowCohort,
	D1_ARCHIVE_PREFIX,
	writeD1RetentionArchiveReceipt,
} from "./d1-retention-archive-receipts";
import { safeExceptionTopology } from "../lib/safe-log-metadata";

/** Rows per R2 object, per logs copy and per delete statement. */
export const D1_ARCHIVE_CHUNK_ROWS = D1_RETENTION_PAGE_ROWS;
/**
 * Shared by policies with expired candidates (leftovers flow to later
 * tables). Each 15-minute tick has to move a few 500-row artifact pages, each
 * costing a few seconds of reads, copies and R2 writes, or the main database
 * grows faster than retention drains it.
 */
const DEFAULT_TIME_BUDGET_MS = 60_000;
// Parquet encoding holds both the decoded rows and the encoded archive.
const PG_ARCHIVE_PAGE_ROWS = 64;
const PG_ARCHIVE_PARTITION_BYTES = 8 * 1024 * 1024;
/** Conflicts kept in `last_report` for repair evidence. */
const D1_RETENTION_CONFLICT_SAMPLE = 20;
/** Waits before each retry of a statement D1 refused as overloaded. */
const OVERLOAD_BACKOFF_MS = [500, 1000, 2000] as const;
/**
 * Pause after each moved page (500 rows: logs copy, R2 write, one main
 * delete). Back-to-back pages overloaded main D1 for live reads (7429) on
 * 20 Nov 2026; 300 ms raised live "Database temporarily unavailable" 503s
 * to ~35 a minute during runs on 21 Nov 2026.
 */
export const D1_RETENTION_PAGE_PAUSE_MS = 1000;

/**
 * The error's message followed by its causes. Drizzle reports "Failed query:
 * <sql>" and keeps D1's own reason (overloaded, timeout) in `cause`.
 */
function errorText(error: unknown): string {
	const parts: string[] = [];
	let current: unknown = error;
	for (let depth = 0; current !== undefined && depth < 4; depth++) {
		parts.push(current instanceof Error ? current.message : String(current));
		current = current instanceof Error ? current.cause : undefined;
	}
	return parts.join(" <- ");
}

function isD1Overloaded(error: unknown): boolean {
	return /overloaded|too many requests|temporarily unavailable/i.test(
		errorText(error),
	);
}

/** Retry `run` with increasing waits while D1 reports itself overloaded. */
export async function withOverloadBackoff<T>(
	run: () => Promise<T>,
	deadline: number,
	sleep: (ms: number) => Promise<void> = (ms) =>
		new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await run();
		} catch (error) {
			const wait = OVERLOAD_BACKOFF_MS[attempt];
			if (
				wait === undefined ||
				!isD1Overloaded(error) ||
				Date.now() + wait >= deadline
			)
				throw error;
			await sleep(wait);
		}
	}
}

/** Wall time per step, summed over a run's pages. */
export interface D1RetentionTimings {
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

interface RetentionCopyReceipt {
	table: string;
	organizationId: string;
	page: number;
	policy: { mode: "move_to_logs_db"; keepDays: number; maxRowsPerRun: number };
	cutoff: D1RetentionPolicyCutoff;
	postgres: { before: number; after: number };
	logsDb: { before: number | null; after: number; matching: number };
	movedRows: number;
	/** Zero-based positions in the archived NDJSON. */
	movedRowIndexes: "all" | number[];
	archive: { key: string; sha256: string };
}

export interface D1RetentionRunResult {
	tables: D1RetentionTableResult[];
	archivedRows: number;
	movedRows: number;
	conflictedRows: number;
	deletedRows: number;
	eligibleBytes: number | null;
}

function emptyResult(policy: D1RetentionPolicyRow): D1RetentionTableResult {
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

function archiveDay(
	tableSpec: D1RetentionTableSpec,
	row: D1RetentionRow,
): string {
	const value = row[tableSpec.timestamp.name];
	if (tableSpec.format === "epoch_seconds" && typeof value === "number") {
		return new Date(value * 1000).toISOString().slice(0, 10);
	}
	return typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value)
		? value.slice(0, 10)
		: "unknown-day";
}

function d1ArchiveObjectKey(
	tableSpec: D1RetentionTableSpec,
	organizationId: string,
	rows: readonly D1RetentionRow[],
	digest: string,
): string {
	const first = rows[0];
	const last = rows[rows.length - 1];
	if (!first || !last) throw new Error("cannot key an empty archive chunk");
	const prefix = `${D1_ARCHIVE_PREFIX}${tableSpec.tableName}/${encodeURIComponent(organizationId)}/${archiveDay(tableSpec, first)}/`;
	const suffix = `-${digest}.ndjson.gz`;
	const key = `${prefix}${encodeURIComponent(String(first.id))}-${encodeURIComponent(String(last.id))}${suffix}`;
	// The key is ASCII after percent-encoding, so its length is the byte count.
	return key.length <= 1_024 ? key : `${prefix}sha256${suffix}`;
}

async function gzipNdjson(ndjson: string): Promise<Uint8Array<ArrayBuffer>> {
	const stream = new Blob([ndjson])
		.stream()
		.pipeThrough(new CompressionStream("gzip"));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

interface ExpiredChunk {
	rows: D1RetentionRow[];
	referencedRows: number;
	after: D1RetentionCursor | null;
	reachedEnd: boolean;
}

/** Preserve the raw page's cursor even when every row is invalid or pinned. */
async function readExpiredChunk(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	cutoff: D1RetentionPolicyCutoff,
	limit: number,
	after: D1RetentionCursor | null,
	deadline: number,
): Promise<ExpiredChunk> {
	const page = await withOverloadBackoff(
		() => readD1RetentionPage(db, tableSpec, after, limit, cutoff),
		deadline,
	);
	const expired = page.filter((row) =>
		isD1RetentionExpired(
			tableSpec,
			row[tableSpec.timestamp.name],
			cutoff,
			row.action,
		),
	);
	const filtered = await withOverloadBackoff(
		() => filterD1RetentionReferencedRows(db, tableSpec, expired, cutoff),
		deadline,
	);
	return {
		...filtered,
		after: page.length ? d1RetentionCursor(page[page.length - 1]!) : after,
		reachedEnd: page.length < limit,
	};
}

/**
 * Copy one chunk into the logs database and classify the read-back. A source
 * row with no logs row at all is a real copy failure: throw, which stops the
 * run before anything is archived or deleted. A row that reads back
 * differently is a divergent earlier copy — insert-or-ignore already refused
 * to rewrite it, and the kernel/runtime event ledgers are not immutable
 * (`updateKernelRuntimeEventMetadata` rewrites `runtime_metadata`/`trace_id`,
 * and deterministic event ids can be re-inserted after the original moved).
 * Those rows are returned as conflicts: their current source version reaches
 * R2 before the main row is deleted, so nothing rewrites the logs copy and no
 * version is discarded.
 */
export async function copyChunkToLogs(
	logsDb: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	rows: readonly D1RetentionRow[],
	deadline: number,
	observation?: { before: Set<string> | null },
): Promise<D1LogsCopyVerification> {
	const copied = await withOverloadBackoff(
		() => copyD1RetentionRowsToLogs(logsDb, tableSpec, rows, observation),
		deadline,
	);
	const check = verifyD1LogsCopy(tableSpec, rows, copied);
	if (check.missing.length > 0) {
		throw new Error(
			`logs copy not verified for ${tableSpec.tableName}: ${check.missing.length} missing (first: ${check.missing[0]})`,
		);
	}
	return check;
}

/**
 * A conditional PUT preserves the original receipt when a page is replayed.
 * `correlationId` labels a newly written object; a replay keeps the original.
 */
export async function archiveChunk(
	bucket: R2Bucket,
	organizationId: string,
	tableSpec: D1RetentionTableSpec,
	rows: readonly D1RetentionRow[],
	cutoff?: D1RetentionPolicyCutoff,
	correlationId?: string,
) {
	bucket = fencedOrganizationBucket(bucket, organizationId);
	const lines = rows.map(({ __fingerprint: _, __timestamp, ...row }) => {
		// Keep Postgres subsecond precision in the archive's ISO representation.
		// The LOGS_DB copy still uses numeric seconds for its timestamp column.
		if (
			tableSpec.tableName === "audit_events" &&
			typeof row.timestamp === "number" &&
			!Number.isInteger(row.timestamp) &&
			typeof __timestamp === "string"
		) {
			row.timestamp = __timestamp
				.replace(" ", "T")
				.replace(/([+-]\d{2})$/, "$1:00");
		}
		return JSON.stringify(row);
	});
	const ndjson = `${lines.join("\n")}\n`;
	const body = await gzipNdjson(ndjson);
	const digest = await sha256Hex(body);
	const key = d1ArchiveObjectKey(tableSpec, organizationId, rows, digest);
	const written = await bucket.put(key, body, {
		sha256: digest,
		onlyIf: { etagDoesNotMatch: "*" },
		httpMetadata: {
			contentType: "application/x-ndjson",
			contentEncoding: "gzip",
		},
		customMetadata: {
			organizationId,
			table: tableSpec.tableName,
			rows: String(rows.length),
			firstId: String(rows[0]?.id),
			lastId: String(rows[rows.length - 1]?.id),
			...(cutoff === undefined
				? {}
				: {
						cutoff:
							typeof cutoff === "object"
								? JSON.stringify(cutoff)
								: String(cutoff),
					}),
			...(correlationId ? { correlationId } : {}),
		},
	});
	const stored = written ?? (await bucket.head(key));
	if (
		!stored ||
		stored.key !== key ||
		stored.size !== body.byteLength ||
		stored.checksums.toJSON().sha256 !== digest ||
		stored.customMetadata?.organizationId !== organizationId ||
		stored.customMetadata.rows !== String(rows.length)
	) {
		throw new Error(`archive object not confirmed: ${key}`);
	}
	return {
		ndjson,
		ids: rows.map((row) => row.id),
		organizationId,
		objectKey: key,
		sha256: digest,
		compressedBytes: body.byteLength,
	};
}

export async function archiveSettledOrgCallCosts(
	db: DbQueryClient,
	logs: DbQueryClient,
	bucket: R2Bucket,
	organizationId: string,
): Promise<{ settledCallCostsArchived: number }> {
	const table = D1_RETENTION_TABLES.tedi_call_costs!;
	const rows = await listSettledCallCostsToArchive(db, organizationId, 20);
	if (rows.length === 0) return { settledCallCostsArchived: 0 };

	const copy = await copyChunkToLogs(logs, table, rows, Date.now() + 10_000);
	if (copy.mismatched.length) {
		throw new Error(
			`Settled organization call costs diverged in logs: ${copy.mismatched.length}`,
		);
	}
	for (const { __rowid: _, ...row } of rows) {
		// One row per object gives it the same key across reordered and retried batches.
		await archiveChunk(bucket, organizationId, table, [row]);
	}
	await acknowledgeSettledCallCostArchive(
		db,
		organizationId,
		rows.map((row) => String(row.id)),
	);
	return { settledCallCostsArchived: rows.length };
}

async function publishArchiveReceipts(
	bucket: R2Bucket,
	objects: Awaited<ReturnType<typeof archiveChunk>>[],
	run: Pick<
		D1RetentionArchiveReceipt,
		"runId" | "scheduledAt" | "build" | "table" | "policy"
	>,
): Promise<void> {
	await Promise.all(
		objects
			.filter(
				({ organizationId }) =>
					organizationId !== D1_RETENTION_PLATFORM_ARCHIVE_OWNER,
			)
			.map(async ({ ndjson, ids, ...object }) => {
				try {
					await writeD1RetentionArchiveReceipt(bucket, {
						...object,
						...run,
						cohort: await archiveRowCohort(ids, ndjson),
					});
				} catch (error) {
					console.warn({
						event: "d1.retention.archive_receipt_failed",
						runId: run.runId,
						table: run.table,
						exception: safeExceptionTopology(error),
					});
				}
			}),
	);
}

async function timed<T>(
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

async function estimateBacklog(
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
interface PolicyTurn {
	policy: D1RetentionPolicyRow;
	result: D1RetentionTableResult;
	sweepFrom: D1RetentionCursor | null;
	/** Non-null when this table uses Postgres monthly partition archival + DROP. */
	pgPartitionSpec?: RetentionPartitionSpec;
}

/** Check prerequisites and probe age before allocating processing time. */
async function preparePolicyTurn(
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

/**
 * Archive expired Postgres monthly partitions to R2 Parquet with verified
 * receipts, then `DROP TABLE` each archived partition. Ensures upcoming
 * monthly partitions exist in one batched round trip before processing.
 */
async function runPgPartitionTurn(
	db: DbQueryClient,
	bucket: R2Bucket | undefined,
	turn: PolicyTurn,
	now: Date,
	deadline: number,
): Promise<void> {
	const { policy, result, pgPartitionSpec: partSpec } = turn;
	const tableSpec = getD1RetentionTableSpec(policy.tableName);
	if (!partSpec || !tableSpec) return;
	const cutoff = d1RetentionPolicyCutoff(tableSpec, now, policy);
	const { timings } = result;
	result.stoppedBy = "done";
	try {
		if (policy.mode !== "dry_run") {
			await ensurePgRetentionPartitions(
				db,
				partSpec,
				upcomingRetentionMonths(now),
			);
		}
		const attached = await timed(timings, "readMs", () =>
			listPgRetentionPartitions(db, partSpec),
		);
		const expired = attached.filter((part) =>
			isPgRetentionPartitionExpired(partSpec, part, cutoff),
		);
		if (expired.length === 0) {
			result.eligibleRows = 0;
			result.eligibleBytes = 0;
			return;
		}
		if (policy.mode === "dry_run") {
			let total = 0;
			for (const part of expired) {
				if (Date.now() >= deadline) {
					result.stoppedBy = "time_budget";
					return;
				}
				total += await timed(timings, "estimateMs", () =>
					countPgRetentionPartitionRows(db, tableSpec, part.name),
				);
			}
			result.eligibleRows = total;
			result.eligibleBytes = null;
			return;
		}
		if (!bucket) {
			result.problem = "archive_bucket_missing";
			result.stoppedBy = "skipped";
			return;
		}
		const dropped: string[] = [];
		const encoder = new TextEncoder();
		partitions: for (const part of expired) {
			if (Date.now() >= deadline) {
				result.stoppedBy = "time_budget";
				break;
			}
			if (
				await timed(timings, "readMs", () =>
					hasPgRetentionPartitionGuardViolation(db, tableSpec, part.name),
				)
			) {
				result.referencedRows += await countPgRetentionPartitionRows(
					db,
					tableSpec,
					part.name,
				);
				continue;
			}
			const rows: D1RetentionRow[] = [];
			const rowBudget = Math.max(0, policy.maxRowsPerRun - result.archivedRows);
			let bytes = 0;
			let after: D1RetentionCursor | null = null;
			while (true) {
				if (Date.now() >= deadline) {
					result.stoppedBy = "time_budget";
					break partitions;
				}
				// Read one extra row when close to the cap to prove exhaustion.
				const limit = Math.min(
					PG_ARCHIVE_PAGE_ROWS,
					rowBudget - rows.length + 1,
				);
				const page = await timed(timings, "readMs", () =>
					readPgRetentionPartitionPage(db, tableSpec, part.name, after, limit),
				);
				timings.pages += 1;
				if (Date.now() >= deadline) {
					result.stoppedBy = "time_budget";
					break partitions;
				}
				if (rows.length + page.length > rowBudget) {
					result.stoppedBy = "row_cap";
					result.problem = "partition_exceeds_remaining_row_budget";
					break partitions;
				}
				if (page.length === 0) break;
				const portablePage = await timed(timings, "readMs", () =>
					expandD1RetentionAuditRefs(db, tableSpec, page),
				);
				for (const row of portablePage) {
					bytes += encoder.encode(JSON.stringify(row)).byteLength;
					if (bytes > PG_ARCHIVE_PARTITION_BYTES) {
						result.stoppedBy = "skipped";
						result.problem = "partition_exceeds_archive_byte_budget";
						break partitions;
					}
					rows.push(row);
				}
				after = d1RetentionCursor(page[page.length - 1]!);
				if (page.length < limit) break;
			}
			if (Date.now() >= deadline) {
				result.stoppedBy = "time_budget";
				break;
			}
			const archivePartitions: LogArchivePartition[] = [];
			if (rows.length > 0) {
				const groups = await groupD1RetentionArchiveRows(db, tableSpec, rows);
				if (Date.now() >= deadline) {
					result.stoppedBy = "time_budget";
					break;
				}
				const written = await timed(timings, "archiveMs", () =>
					Promise.all(
						[...groups].map(([ownerId, group]) =>
							writeR2ParquetArchivePartition({
								bucket,
								spec: partSpec,
								tableSpec,
								partition: part,
								ownerId,
								rows: group,
								now,
							}),
						),
					),
				);
				archivePartitions.push(...written);
				result.archivedRows += rows.length;
				result.objects += written.length;
			}
			const wasDropped = await timed(timings, "deleteMs", () =>
				dropPgRetentionPartition(
					db,
					partSpec,
					tableSpec,
					part,
					cutoff,
					archivePartitions,
					rows.length,
				),
			);
			if (wasDropped) {
				dropped.push(part.name);
				result.deletedRows += rows.length;
				result.movedRows += rows.length;
			}
		}
		if (dropped.length > 0) result.droppedPartitions = dropped;
		if (result.stoppedBy === "done" && result.referencedRows === 0) {
			result.eligibleRows = 0;
			result.eligibleBytes = 0;
		}
	} catch (error) {
		result.stoppedBy = "error";
		result.error = errorText(error);
	}
}

/** Head passes reconsider released pins; sweeps resume beyond older pinned pages. */
async function movePages(
	db: DbQueryClient,
	logsDb: DbQueryClient | undefined,
	bucket: R2Bucket | undefined,
	policy: D1RetentionPolicyRow,
	now: Date,
	deadline: number,
	turn: PolicyTurn,
	phase: "head" | "sweep",
	pagePauseMs: number,
	scheduledArchiveBuild: string | undefined,
	onCopyReceipt?: (receipt: RetentionCopyReceipt) => void,
): Promise<void> {
	const { result } = turn;
	const tableSpec = getD1RetentionTableSpec(policy.tableName);
	if (!tableSpec) return;
	const copyOnly = policy.mode === "copy_to_logs_db";
	const archives = policy.mode === "move_to_logs_db" || copyOnly;
	const reportCopy =
		policy.mode === "move_to_logs_db" && coreStore(db) === "postgres"
			? onCopyReceipt
			: undefined;
	const cutoff = d1RetentionPolicyCutoff(tableSpec, now, policy);
	const { timings } = result;
	let after = copyOnly
		? result.scanAfter
		: phase === "head"
			? null
			: turn.sweepFrom;
	turn.sweepFrom = null;
	result.stoppedBy = "done";
	const rowCap = Math.max(0, policy.maxRowsPerRun);
	try {
		while (true) {
			const remaining =
				rowCap - (copyOnly ? result.archivedRows : result.deletedRows);
			if (remaining <= 0) {
				result.stoppedBy = "row_cap";
				break;
			}
			if (Date.now() >= deadline) {
				result.stoppedBy = "time_budget";
				break;
			}
			const {
				rows,
				referencedRows,
				after: nextAfter,
				reachedEnd,
			} = await timed(timings, "readMs", () =>
				readExpiredChunk(
					db,
					tableSpec,
					cutoff,
					Math.min(D1_ARCHIVE_CHUNK_ROWS, remaining),
					after,
					deadline,
				),
			);
			timings.pages += 1;
			result.referencedRows += referencedRows;
			after = nextAfter;
			if (phase === "head" && rows.length === 0) {
				if (reachedEnd) result.scanAfter = null;
				else turn.sweepFrom = result.scanAfter ?? after;
				break;
			}
			if (rows.length === 0) {
				result.scanAfter = reachedEnd ? null : after;
				if (reachedEnd) break;
				continue;
			}
			let conflicted = 0;
			const logsObservation: { before: Set<string> | null } | undefined =
				reportCopy ? { before: null } : undefined;
			let mismatched: string[] = [];
			const portableRows = archives
				? await timed(timings, "readMs", () =>
						withOverloadBackoff(
							() => expandD1RetentionAuditRefs(db, tableSpec, rows),
							deadline,
						),
					)
				: rows;
			if (archives && logsDb) {
				const check = await timed(timings, "copyMs", () =>
					copyChunkToLogs(
						logsDb,
						tableSpec,
						portableRows,
						deadline,
						logsObservation,
					),
				);
				mismatched = check.mismatched;
				conflicted = check.mismatched.length;
				result.conflictedRows += conflicted;
				for (const id of check.mismatched) {
					if (result.conflicts.length >= D1_RETENTION_CONFLICT_SAMPLE) break;
					result.conflicts.push({
						id,
						columns: check.divergentColumns[id] ?? [],
					});
				}
				if (copyOnly && conflicted > 0) {
					throw new Error(
						`Platform call-cost copies differ for ${conflicted} rows`,
					);
				}
			}
			let objects: Awaited<ReturnType<typeof archiveChunk>>[] = [];
			const groups =
				archives && bucket
					? await groupD1RetentionArchiveRows(db, tableSpec, portableRows)
					: undefined;
			const orgGroups = groups ? [...groups] : [];
			if (groups && bucket) {
				const archiveBucket = bucket;
				// One object per organization; all must be confirmed before the delete.
				objects = await timed(timings, "archiveMs", () =>
					Promise.all(
						orgGroups.map(([organizationId, group]) =>
							archiveChunk(
								archiveBucket,
								organizationId,
								tableSpec,
								group,
								cutoff,
							),
						),
					),
				);
				for (const group of groups.values()) {
					result.archivedRows += group.length;
					result.objects += 1;
				}
			}
			if (!copyOnly) {
				const sourceObservation:
					| { deleted: string[]; remaining: string[] }
					| undefined = reportCopy ? { deleted: [], remaining: [] } : undefined;
				const deleted = await timed(timings, "deleteMs", () =>
					withOverloadBackoff(
						() =>
							deleteD1RetentionRows(
								db,
								tableSpec,
								rows,
								cutoff,
								sourceObservation,
							),
						deadline,
					),
				);
				result.movedRows += deleted - Math.min(deleted, conflicted);
				result.deletedRows += deleted;
				result.skippedRows += rows.length - deleted;
				const receiptPolicy = {
					mode: "move_to_logs_db" as const,
					keepDays: d1RetentionEffectiveKeepDays(tableSpec, policy),
					maxRowsPerRun: policy.maxRowsPerRun,
				};
				// This is evidence for the archived cohort, even if a delete guard skipped rows.
				if (
					bucket &&
					scheduledArchiveBuild &&
					policy.mode === "move_to_logs_db"
				) {
					await publishArchiveReceipts(bucket, objects, {
						runId: `cron-${now.getTime()}`,
						scheduledAt: now.toISOString(),
						build: scheduledArchiveBuild,
						table: tableSpec.tableName,
						policy: { ...receiptPolicy, cutoff },
					});
				}
				if (reportCopy && logsObservation && sourceObservation) {
					const removed = new Set(sourceObservation.deleted);
					const remaining = new Set(sourceObservation.remaining);
					const divergent = new Set(mismatched);
					const before = logsObservation.before;
					for (const [index, [organizationId, group]] of orgGroups.entries()) {
						const ids = group.map(d1RetentionRowId);
						const movedRowIndexes = ids.flatMap((id, index) =>
							removed.has(id) && !divergent.has(id) ? [index] : [],
						);
						reportCopy({
							table: tableSpec.tableName,
							organizationId,
							page: timings.pages,
							policy: receiptPolicy,
							cutoff,
							postgres: {
								before: ids.length,
								after: ids.filter((id) => remaining.has(id)).length,
							},
							logsDb: {
								before: before
									? ids.filter((id) => before.has(id)).length
									: null,
								// Missing readback rows abort the page before archiving.
								after: ids.length,
								matching: ids.filter((id) => !divergent.has(id)).length,
							},
							movedRows: movedRowIndexes.length,
							movedRowIndexes:
								movedRowIndexes.length === ids.length ? "all" : movedRowIndexes,
							archive: {
								key: objects[index]!.objectKey,
								sha256: objects[index]!.sha256,
							},
						});
						result.copyReceiptGroups = (result.copyReceiptGroups ?? 0) + 1;
					}
				}
			}
			if (phase === "sweep" || reachedEnd)
				result.scanAfter = reachedEnd ? null : after;
			if (reachedEnd) break;
			// Leave the main database room for live reads between deletes.
			if (pagePauseMs > 0 && Date.now() + pagePauseMs < deadline)
				await new Promise((resolve) => setTimeout(resolve, pagePauseMs));
		}
	} catch (error) {
		result.stoppedBy = "error";
		result.error = errorText(error);
		turn.sweepFrom = null;
	}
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
