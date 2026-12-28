import { d1RetentionPolicyCutoff } from "@tedix/db/queries/d1-retention";
import { getD1RetentionTableSpec } from "@tedix/db/queries/d1-retention-tables";
import { expandD1RetentionAuditRefs } from "@tedix/db/queries/d1-retention-copy";
import {
	countPgRetentionPartitionRows,
	dropPgRetentionPartition,
	ensurePgRetentionPartitions,
	hasPgRetentionPartitionGuardViolation,
	isPgRetentionPartitionExpired,
	listPgRetentionPartitions,
	readPgRetentionPartitionPage,
} from "@tedix/db/queries/d1-retention-partitions";
import { upcomingRetentionMonths } from "@tedix/db/queries/d1-retention-archive";
import {
	type D1RetentionCursor,
	d1RetentionCursor,
	type D1RetentionRow,
	groupD1RetentionArchiveRows,
} from "@tedix/db/queries/d1-retention-rows";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { LogArchivePartition } from "@tedix/db/utils/log-archive";
import { type PolicyTurn, timed } from "./d1-retention-archive-backlog";
import { errorText } from "./d1-retention-archive-chunks";
import { writeR2ParquetArchivePartition } from "./r2-log-archive";

export { movePages, type RetentionCopyReceipt } from "./pg-retention-page-move";

// Parquet encoding holds both the decoded rows and the encoded archive.
const PG_ARCHIVE_PAGE_ROWS = 64;
const PG_ARCHIVE_PARTITION_BYTES = 8 * 1024 * 1024;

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
