import type { D1RetentionArchiveReceipt } from "@tedix/api-contract/schemas/d1-retention-archive";
import {
	type D1RetentionPolicyCutoff,
	isD1RetentionExpired,
} from "@tedix/db/queries/d1-retention";
import {
	D1_RETENTION_PAGE_ROWS,
	D1_RETENTION_TABLES,
	type D1RetentionTableSpec,
} from "@tedix/db/queries/d1-retention-tables";
import {
	acknowledgeSettledCallCostArchive,
	D1_RETENTION_PLATFORM_ARCHIVE_OWNER,
	type D1RetentionCursor,
	d1RetentionCursor,
	type D1RetentionRow,
	listSettledCallCostsToArchive,
	readD1RetentionPage,
} from "@tedix/db/queries/d1-retention-rows";
import { filterD1RetentionReferencedRows } from "@tedix/db/queries/d1-retention-guards";
import {
	copyD1RetentionRowsToLogs,
	type D1LogsCopyVerification,
	verifyD1LogsCopy,
} from "@tedix/db/queries/d1-retention-copy";
import type { DbQueryClient } from "@tedix/db/query-client";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import {
	archiveRowCohort,
	D1_ARCHIVE_PREFIX,
	writeD1RetentionArchiveReceipt,
} from "./d1-retention-archive-receipts";
import { fencedOrganizationBucket } from "./organization-storage-write";

/** Rows per R2 object, per logs copy and per delete statement. */
export const D1_ARCHIVE_CHUNK_ROWS = D1_RETENTION_PAGE_ROWS;

/** Waits before each retry of a statement D1 refused as overloaded. */
const OVERLOAD_BACKOFF_MS = [500, 1000, 2000] as const;

/**
 * The error's message followed by its causes. Drizzle reports "Failed query:
 * <sql>" and keeps D1's own reason (overloaded, timeout) in `cause`.
 */
export function errorText(error: unknown): string {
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
export async function readExpiredChunk(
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

export async function publishArchiveReceipts(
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
