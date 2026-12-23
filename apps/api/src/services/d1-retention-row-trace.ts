/**
 * Trace one allowed retention row through the same fences a scheduled
 * `move_to_logs_db` page uses, under one correlation id:
 *
 * 1. LOGS_DB copy: insert-or-ignore, read back and compare every column.
 * 2. R2 archive: gzip NDJSON with a SHA-256 checksum, confirmed by head and
 *    by reading the bytes back.
 * 3. Historical read: the row by id under the organization's scope in LOGS_DB.
 * 4. Source removal: the guarded delete (age, references, fingerprint), then
 *    the same tenant-scoped read against the core store.
 *
 * The row must belong to a table whose policy is `move_to_logs_db`, be past
 * the policy cutoff, belong to the named organization and not be pinned.
 * Each step must pass before the next one runs, so a stopped trace leaves the
 * source row in place (or, after a delete, in LOGS_DB and R2). A dry run
 * checks the row and writes nothing. Applied traces store their receipt
 * under the organization's archive receipts in R2.
 */

import type {
	D1RetentionRowTraceInput,
	D1RetentionRowTraceReceipt,
	D1RetentionRowTraceRefusal,
} from "@tedix/api-contract/schemas/d1-retention-row-trace";
import { coreStore } from "@tedix/db/core-store/dialect";
import {
	d1RetentionEffectiveKeepDays,
	d1RetentionPolicyCutoff,
	d1RetentionPolicyProblem,
	isD1RetentionExpired,
	listActiveD1RetentionPolicies,
} from "@tedix/db/queries/d1-retention";
import { getD1RetentionTableSpec } from "@tedix/db/queries/d1-retention-tables";
import {
	hasD1RetentionTenantColumn,
	readD1RetentionRow,
	readD1RetentionTenantRow,
} from "@tedix/db/queries/d1-retention-rows";
import {
	deleteD1RetentionRows,
	filterD1RetentionReferencedRows,
} from "@tedix/db/queries/d1-retention-guards";
import {
	d1RetentionRowId,
	expandD1RetentionAuditRefs,
	verifyD1LogsCopy,
} from "@tedix/db/queries/d1-retention-copy";
import { isPgPartitionedTable } from "@tedix/db/queries/d1-retention-partitions";
import type { DbQueryClient } from "@tedix/db/query-client";
import { getRetentionPartitionSpec } from "@tedix/db/schema-pg/retention-partitions";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	archiveChunk,
	copyChunkToLogs,
	withOverloadBackoff,
} from "./d1-retention-archive-chunks";
import {
	d1RetentionRowTraceReceiptKey,
	writeD1RetentionRowTraceReceipt,
} from "./d1-retention-archive-receipts";

/** One row needs a few round trips; overload retries stop at this deadline. */
const TRACE_BUDGET_MS = 30_000;

export class D1RetentionRowTraceReplayError extends Error {}

export async function traceD1RetentionRow(params: {
	db: DbQueryClient;
	logsDb?: DbQueryClient;
	bucket?: R2Bucket;
	input: Required<Omit<D1RetentionRowTraceInput, "correlationId">> & {
		correlationId: string;
	};
	now: Date;
	build: string | null;
}): Promise<D1RetentionRowTraceReceipt> {
	const { db, logsDb, bucket, input, now } = params;
	const deadline = Date.now() + TRACE_BUDGET_MS;
	const receipt: D1RetentionRowTraceReceipt = {
		correlationId: input.correlationId,
		table: input.table,
		organizationId: input.organizationId,
		rowId: input.rowId,
		dryRun: input.dryRun,
		tracedAt: now.toISOString(),
		build: params.build,
		coreStore: coreStore(db) === "postgres" ? "postgres" : "d1",
		outcome: "refused",
		refusal: null,
		policyProblem: null,
		stoppedAt: null,
		error: null,
		policy: null,
		steps: {
			logsCopy: null,
			archive: null,
			historicalRead: null,
			sourceRemoval: null,
		},
		receiptKey: null,
	};
	const refuse = (refusal: D1RetentionRowTraceRefusal) => {
		receipt.refusal = refusal;
		return receipt;
	};

	const tableSpec = getD1RetentionTableSpec(input.table);
	const policy = (await listActiveD1RetentionPolicies(db)).find(
		(row) => row.tableName === input.table,
	);
	if (!tableSpec || !policy) return refuse("no_policy");
	receipt.policyProblem = d1RetentionPolicyProblem(policy);
	if (receipt.policyProblem) return refuse("policy_problem");
	const cutoff = d1RetentionPolicyCutoff(tableSpec, now, policy);
	receipt.policy = {
		mode: policy.mode,
		keepDays: d1RetentionEffectiveKeepDays(tableSpec, policy),
		cutoff,
	};
	if (policy.mode !== "move_to_logs_db")
		return refuse("policy_not_move_to_logs_db");
	if (!logsDb) return refuse("logs_db_missing");
	if (!bucket) return refuse("archive_bucket_missing");
	// Monthly partitions retire whole partitions, never single rows.
	if (
		receipt.coreStore === "postgres" &&
		getRetentionPartitionSpec(input.table) &&
		(await isPgPartitionedTable(db, input.table))
	)
		return refuse("partitioned_table");
	if (!hasD1RetentionTenantColumn(tableSpec)) return refuse("no_tenant_column");

	const row = await withOverloadBackoff(
		() => readD1RetentionRow(db, tableSpec, input.rowId),
		deadline,
	);
	if (!row) return refuse("row_not_found");
	if (row.organization_id !== input.organizationId)
		return refuse("other_organization");
	if (
		!isD1RetentionExpired(
			tableSpec,
			row[tableSpec.timestamp.name],
			cutoff,
			row.action,
		)
	)
		return refuse("not_expired");
	const { rows: movable } = await withOverloadBackoff(
		() => filterD1RetentionReferencedRows(db, tableSpec, [row], cutoff),
		deadline,
	);
	if (movable.length !== 1) return refuse("pinned");
	if (input.dryRun) {
		receipt.outcome = "planned";
		return receipt;
	}

	const receiptKey = d1RetentionRowTraceReceiptKey(
		input.table,
		input.organizationId,
		input.correlationId,
	);
	if (await bucket.head(receiptKey))
		throw new D1RetentionRowTraceReplayError(
			`Correlation id ${input.correlationId} already has a trace receipt`,
		);
	receipt.outcome = "stopped";
	const run = async () => {
		const [portable] = await withOverloadBackoff(
			() => expandD1RetentionAuditRefs(db, tableSpec, movable),
			deadline,
		);
		const id = d1RetentionRowId(row);

		receipt.stoppedAt = "logs_copy";
		const observation: { before: Set<string> | null } = { before: null };
		const copy = await copyChunkToLogs(
			logsDb,
			tableSpec,
			[portable!],
			deadline,
			observation,
		);
		receipt.steps.logsCopy = {
			presentBefore: observation.before?.has(id) ?? false,
			status: copy.mismatched.length ? "conflict" : "verified",
			divergentColumns: copy.divergentColumns[id] ?? [],
		};
		// A divergent logs copy is never rewritten; leave the source for the scheduled run.
		if (copy.mismatched.length) return;

		receipt.stoppedAt = "archive";
		const archived = await archiveChunk(
			bucket,
			input.organizationId,
			tableSpec,
			[portable!],
			cutoff,
			input.correlationId,
		);
		const stored = await bucket.get(archived.objectKey);
		const readback = !stored
			? "missing"
			: (await sha256Hex(await stored.arrayBuffer())) === archived.sha256
				? "verified"
				: "checksum_mismatch";
		receipt.steps.archive = {
			key: archived.objectKey,
			sha256: archived.sha256,
			compressedBytes: archived.compressedBytes,
			readback,
		};
		if (readback !== "verified") return;

		receipt.stoppedAt = "historical_read";
		const history = await withOverloadBackoff(
			() =>
				readD1RetentionTenantRow(logsDb, tableSpec, input.organizationId, id),
			deadline,
		);
		const historical = !history
			? "missing"
			: verifyD1LogsCopy(tableSpec, [portable!], new Map([[id, history]]))
						.mismatched.length
				? "divergent"
				: "matching";
		receipt.steps.historicalRead = { logsDb: historical };
		if (historical !== "matching") return;

		receipt.stoppedAt = "source_removal";
		const removal = { deleted: [] as string[], remaining: [] as string[] };
		await withOverloadBackoff(
			() => deleteD1RetentionRows(db, tableSpec, movable, cutoff, removal),
			deadline,
		);
		const core = await withOverloadBackoff(
			() => readD1RetentionTenantRow(db, tableSpec, input.organizationId, id),
			deadline,
		);
		receipt.steps.sourceRemoval = {
			deleted: removal.deleted.includes(id),
			core: core ? "present" : "absent",
		};
		if (!removal.deleted.includes(id) || core) return;

		receipt.stoppedAt = null;
		receipt.outcome = "traced";
	};
	try {
		await run();
	} catch (error) {
		// `stoppedAt` names the step that threw; the receipt records why.
		receipt.error = (
			error instanceof Error ? error.message : String(error)
		).slice(0, 500);
	}
	if (
		await writeD1RetentionRowTraceReceipt(
			bucket,
			receiptKey,
			input.organizationId,
			{ ...receipt, receiptKey },
		)
	)
		receipt.receiptKey = receiptKey;
	return receipt;
}
