import { coreStore } from "@tedix/db/core-store/dialect";
import {
	d1RetentionEffectiveKeepDays,
	type D1RetentionPolicyCutoff,
	d1RetentionPolicyCutoff,
	getD1RetentionTableSpec,
} from "@tedix/db/queries/d1-retention";
import {
	type D1RetentionCursor,
	d1RetentionCursor,
	type D1RetentionRow,
	groupD1RetentionArchiveRows,
} from "@tedix/db/queries/d1-retention-rows";
import { deleteD1RetentionRows } from "@tedix/db/queries/d1-retention-guards";
import {
	d1RetentionRowId,
	expandD1RetentionAuditRefs,
} from "@tedix/db/queries/d1-retention-copy";
import {
	countPgRetentionPartitionRows,
	dropPgRetentionPartition,
	ensurePgRetentionPartitions,
	hasPgRetentionPartitionGuardViolation,
	isPgRetentionPartitionExpired,
	listPgRetentionPartitions,
	readPgRetentionPartitionPage,
	upcomingRetentionMonths,
} from "@tedix/db/queries/d1-retention-partitions";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { D1RetentionPolicyRow } from "@tedix/db/schema/d1-retention";
import type { LogArchivePartition } from "@tedix/db/utils/log-archive";
import { type PolicyTurn, timed } from "./d1-retention-archive-backlog";
import {
	archiveChunk,
	copyChunkToLogs,
	D1_ARCHIVE_CHUNK_ROWS,
	errorText,
	publishArchiveReceipts,
	readExpiredChunk,
	withOverloadBackoff,
} from "./d1-retention-archive-chunks";
import { writeR2ParquetArchivePartition } from "./r2-log-archive";

// Parquet encoding holds both the decoded rows and the encoded archive.
const PG_ARCHIVE_PAGE_ROWS = 64;
const PG_ARCHIVE_PARTITION_BYTES = 8 * 1024 * 1024;
/** Conflicts kept in `last_report` for repair evidence. */
const D1_RETENTION_CONFLICT_SAMPLE = 20;

export interface RetentionCopyReceipt {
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

/**
 * Archive expired Postgres monthly partitions to R2 Parquet with verified
 * receipts, then `DROP TABLE` each archived partition. Ensures upcoming
 * monthly partitions exist in one batched round trip before processing.
 */
export async function runPgPartitionTurn(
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
export async function movePages(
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
