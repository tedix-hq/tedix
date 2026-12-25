/**
 * R2 Parquet archive writer and `LogArchiveSource` reader for Postgres monthly
 * retention partitions.
 *
 * Each dropped Postgres monthly partition writes one verified Parquet object
 * and one matching `.receipt.json` manifest per tenant owner under
 * `pg-archive/v1/<table>/<ownerId>/<YYYY-MM>/<partitionId>.parquet`.
 *
 * Readers use `createR2ParquetLogArchiveSource(bucket)` (always wrapped with
 * `createTenantLogArchiveReader`) so unverified or mismatched partitions are
 * never served and cross-tenant reads are rejected.
 */

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { DbClient } from "@tedix/db/client";
import { postgresClientView } from "@tedix/db/core-store/client";
import {
	configureLogArchives,
	configureLogStore,
	getLogStores,
} from "@tedix/db/log-stores";
import {
	type D1RetentionTableSpec,
	getD1RetentionTableSpec,
} from "@tedix/db/queries/d1-retention-tables";
import { type D1RetentionRow } from "@tedix/db/queries/d1-retention-rows";
import {
	hydrateRetentionArchiveRow,
	parquetColumnsForRetentionTable,
	type PgRetentionPartitionInfo,
} from "@tedix/db/queries/d1-retention-partitions";
import {
	getRetentionPartitionSpec,
	type RetentionPartitionSpec,
} from "@tedix/db/schema-pg/retention-partitions";
import {
	LOG_ARCHIVE_FORMAT,
	type LogArchiveAuthorizer,
	type LogArchivePage,
	type LogArchivePartition,
	type LogArchiveRange,
	type LogArchiveReadRequest,
	type LogArchiveReceipt,
	type LogArchiveScope,
	type LogArchiveSource,
	createTenantLogArchiveReader,
	logArchiveRemovalBlocker,
	readableLogArchivePartitions,
} from "@tedix/db/utils/log-archive";
import { compareLogText } from "@tedix/db/utils/log-store";
import { decodeParquet } from "@tedix/db/utils/parquet";
import { encodeParquet } from "@tedix/db/utils/parquet-encode";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { fencedOrganizationBucket } from "./organization-storage-write";

export const PG_ARCHIVE_PREFIX = "pg-archive/v1/";

export function pgArchiveObjectKey(
	table: string,
	ownerId: string,
	month: string,
	partitionId: string,
): string {
	return `${PG_ARCHIVE_PREFIX}${table}/${encodeURIComponent(ownerId)}/${month}/${encodeURIComponent(partitionId)}.parquet`;
}

export function pgArchiveReceiptKey(
	table: string,
	ownerId: string,
	month: string,
	partitionId: string,
): string {
	return `${PG_ARCHIVE_PREFIX}${table}/${encodeURIComponent(ownerId)}/${month}/${encodeURIComponent(partitionId)}.receipt.json`;
}

/**
 * Write one tenant's Parquet slice of a Postgres monthly partition to R2 and
 * persist its verified receipt manifest. Throws if either R2 write cannot be
 * confirmed by size and SHA-256 checksum.
 */
export async function writeR2ParquetArchivePartition(params: {
	bucket: R2Bucket;
	spec: RetentionPartitionSpec;
	tableSpec: D1RetentionTableSpec;
	partition: PgRetentionPartitionInfo;
	ownerId: string;
	rows: readonly D1RetentionRow[];
	now: Date;
}): Promise<LogArchivePartition> {
	const { spec, tableSpec, partition, ownerId, rows, now } = params;
	const bucket = fencedOrganizationBucket(params.bucket, ownerId);
	const columns = parquetColumnsForRetentionTable(tableSpec);
	const cleanRows = rows.map(
		({ __fingerprint: _, __timestamp: _ts, ...rest }) => rest,
	);
	const bytes = encodeParquet(columns, cleanRows, {
		"tedix.table": spec.tableName,
		"tedix.owner_id": ownerId,
		"tedix.month": partition.month,
		"tedix.partition": partition.name,
	});
	const digest = await sha256Hex(bytes);
	const objectKey = pgArchiveObjectKey(
		spec.tableName,
		ownerId,
		partition.month,
		partition.name,
	);
	const written = await bucket.put(objectKey, bytes, {
		sha256: digest,
		httpMetadata: {
			contentType: "application/vnd.apache.parquet",
		},
		customMetadata: {
			table: spec.tableName,
			ownerId,
			month: partition.month,
			partitionId: partition.name,
			format: LOG_ARCHIVE_FORMAT,
			rows: String(rows.length),
		},
	});
	const stored = written ?? (await bucket.head(objectKey));
	if (
		!stored ||
		stored.key !== objectKey ||
		stored.size !== bytes.byteLength ||
		stored.checksums.toJSON().sha256 !== digest
	) {
		throw new Error(`Parquet archive object not confirmed: ${objectKey}`);
	}

	const nowIso = now.toISOString();
	const receipt: LogArchiveReceipt = {
		id: `${partition.name}:${ownerId}:${digest.slice(0, 16)}`,
		partitionId: partition.name,
		table: spec.tableName,
		ownerId,
		month: partition.month,
		objectKey,
		format: LOG_ARCHIVE_FORMAT,
		rowCount: rows.length,
		checksum: `sha256:${digest}`,
		verifiedAt: nowIso,
	};
	const archivePartition: LogArchivePartition = {
		id: partition.name,
		table: spec.tableName,
		ownerId,
		month: partition.month,
		from: partition.from,
		to: partition.to,
		objectKey,
		format: LOG_ARCHIVE_FORMAT,
		rowCount: rows.length,
		createdAt: nowIso,
		receipt,
	};
	const blocker = logArchiveRemovalBlocker(archivePartition);
	if (blocker !== null) {
		throw new Error(
			`Constructed archive receipt failed verification: ${blocker}`,
		);
	}

	const receiptKey = pgArchiveReceiptKey(
		spec.tableName,
		ownerId,
		partition.month,
		partition.name,
	);
	const receiptBytes = new TextEncoder().encode(
		JSON.stringify(archivePartition),
	);
	const receiptDigest = await sha256Hex(receiptBytes);
	const writtenReceipt = await bucket.put(receiptKey, receiptBytes, {
		sha256: receiptDigest,
		httpMetadata: { contentType: "application/json" },
		customMetadata: {
			table: spec.tableName,
			ownerId,
			month: partition.month,
			partitionId: partition.name,
		},
	});
	const storedReceipt = writtenReceipt ?? (await bucket.head(receiptKey));
	if (
		!storedReceipt ||
		storedReceipt.key !== receiptKey ||
		storedReceipt.size !== receiptBytes.byteLength ||
		storedReceipt.checksums.toJSON().sha256 !== receiptDigest
	) {
		throw new Error(`Parquet archive receipt not confirmed: ${receiptKey}`);
	}

	return archivePartition;
}

function rowTimestampComparable(
	tableSpec: D1RetentionTableSpec,
	raw: Record<string, JsonValue>,
): string {
	const val = raw[tableSpec.timestamp.name];
	if (tableSpec.format === "epoch_seconds") {
		return new Date(Number(val) * 1000).toISOString();
	}
	return String(val ?? "");
}

function parseArchiveCursor(
	cursor: string | undefined,
): { timestamp: string; id: string } | null {
	if (!cursor) return null;
	const sep = cursor.indexOf("\u0000");
	if (sep <= 0) return null;
	return { timestamp: cursor.slice(0, sep), id: cursor.slice(sep + 1) };
}

export function formatArchiveCursor(timestamp: string, id: string): string {
	return `${timestamp}\u0000${id}`;
}

function normalizeBoundForCompare(
	spec: Pick<RetentionPartitionSpec, "boundType">,
	bound: string | undefined,
): string | undefined {
	if (!bound) return undefined;
	if (spec.boundType === "timestamp") {
		const ms = Date.parse(bound);
		return Number.isFinite(ms) ? new Date(ms).toISOString() : bound;
	}
	return bound;
}

/**
 * Create a tenant-enforced `LogArchiveSource` backed by R2 Parquet partitions
 * written by `writeR2ParquetArchivePartition`.
 */
export function createR2ParquetLogArchiveSource(
	bucket: R2Bucket,
	authorize: LogArchiveAuthorizer = () => {},
): LogArchiveSource {
	const listPartitions = async (
		scope: LogArchiveScope,
		range: LogArchiveRange = {},
	): Promise<readonly LogArchivePartition[]> => {
		const prefix = `${PG_ARCHIVE_PREFIX}${scope.table}/${encodeURIComponent(scope.ownerId)}/`;
		const partitions: LogArchivePartition[] = [];
		const readManifest = async (key: string) => {
			const obj = await bucket.get(key);
			if (!obj) return;
			const text = await obj.text();
			try {
				const parsed = JSON.parse(text) as LogArchivePartition;
				if (
					parsed &&
					parsed.table === scope.table &&
					parsed.ownerId === scope.ownerId &&
					/^\d{4}-(0[1-9]|1[0-2])$/.test(parsed.month) &&
					obj.key ===
						pgArchiveReceiptKey(
							scope.table,
							scope.ownerId,
							parsed.month,
							parsed.id,
						) &&
					parsed.objectKey ===
						pgArchiveObjectKey(
							scope.table,
							scope.ownerId,
							parsed.month,
							parsed.id,
						)
				) {
					if (range.to && parsed.from >= range.to) return;
					if (range.from && parsed.to <= range.from) return;
					partitions.push(parsed);
				}
			} catch {
				// Ignore corrupt manifests; logArchiveRemovalBlocker never admits them.
			}
		};
		let cursor: string | undefined;
		do {
			const listed = await bucket.list({ prefix, cursor });
			const keys = listed.objects
				.map((obj) => obj.key)
				.filter((key) => {
					const month = key.slice(prefix.length, prefix.length + 7);
					return (
						key.endsWith(".receipt.json") &&
						(!range.from || month >= range.from.slice(0, 7)) &&
						(!range.to || month <= range.to.slice(0, 7))
					);
				});
			for (let i = 0; i < keys.length; i += 16)
				await Promise.all(keys.slice(i, i + 16).map(readManifest));
			cursor = listed.truncated ? listed.cursor : undefined;
		} while (cursor);
		partitions.sort(
			(a, b) => a.month.localeCompare(b.month) || a.id.localeCompare(b.id),
		);
		return partitions;
	};

	const rawSource: LogArchiveSource = {
		listPartitions,
		async receipt(partition) {
			const key = pgArchiveReceiptKey(
				partition.table,
				partition.ownerId,
				partition.month,
				partition.id,
			);
			const obj = await bucket.get(key);
			if (!obj) return null;
			try {
				const parsed = JSON.parse(await obj.text()) as LogArchivePartition;
				return parsed.receipt ?? null;
			} catch {
				return null;
			}
		},
		async readPage<T = Record<string, unknown>>(
			request: LogArchiveReadRequest,
		): Promise<LogArchivePage<T>> {
			const tableSpec = getD1RetentionTableSpec(request.table);
			// D1 receipt copies can be archived even though the core attribution
			// table must retain its global unique keys and is not partitioned.
			const partSpec =
				request.table === "external_agent_attributions"
					? ({
							boundType: "text",
							tenantScope: "organization",
							ownerColumn: "organization_id",
						} as const)
					: getRetentionPartitionSpec(request.table);
			if (!tableSpec || !partSpec) return { rows: [], hasMore: false };

			const fromBound = normalizeBoundForCompare(partSpec, request.from);
			const toBound = normalizeBoundForCompare(partSpec, request.to);
			const all = await listPartitions(request, {
				from: fromBound,
				to: toBound,
			});
			const verified = readableLogArchivePartitions(all, {
				from: fromBound,
				to: toBound,
			});
			const selected = request.partitionIds
				? verified.filter((p) => request.partitionIds!.includes(p.id))
				: verified;
			if (selected.length === 0) return { rows: [], hasMore: false };

			const orderedPartitions = [...selected].sort((a, b) =>
				request.order === "desc"
					? b.month.localeCompare(a.month) || b.id.localeCompare(a.id)
					: a.month.localeCompare(b.month) || a.id.localeCompare(b.id),
			);

			const parsedCursor = parseArchiveCursor(request.cursor);
			const limit = Math.max(0, request.limit);
			const matched: Array<{ ts: string; id: string; hydrated: T }> = [];
			const filters =
				request.auditSearch && Object.entries(request.auditSearch);
			let total = 0;
			const compareText =
				request.binaryIdOrder || request.table === "kernel_runtime_events"
					? compareLogText
					: (a: string, b: string) => a.localeCompare(b);

			const sign = request.order === "desc" ? -1 : 1;
			const sortPage = () =>
				matched.sort(
					(a, b) => sign * (compareText(a.ts, b.ts) || compareText(a.id, b.id)),
				);
			for (const [index, part] of orderedPartitions.entries()) {
				// A later month in scan order cannot change a page that already has a lookahead row.
				if (
					!filters &&
					matched.length > limit &&
					part.month !== orderedPartitions[index - 1]?.month
				)
					break;

				const obj = await bucket.get(part.objectKey);
				if (!obj) continue;
				const bytes = new Uint8Array(await obj.arrayBuffer());
				const actualDigest = `sha256:${await sha256Hex(bytes)}`;
				if (part.receipt?.checksum !== actualDigest) continue;

				const decoded = decodeParquet(bytes);
				if (decoded.rows.length !== part.rowCount)
					throw new Error("Archive row count does not match its receipt");
				for (const raw of decoded.rows) {
					if (
						partSpec.tenantScope === "organization" &&
						partSpec.ownerColumn &&
						raw[partSpec.ownerColumn] !== request.ownerId
					)
						throw new Error("Archive row does not match its organization");
					const ts = rowTimestampComparable(tableSpec, raw);
					const id = String(raw.id ?? "");
					if (fromBound && ts < fromBound) continue;
					if (toBound && ts > toBound) continue;
					if (filters) {
						if (
							filters.some(
								([column, value]) =>
									value !== undefined && raw[column] !== value,
							)
						)
							continue;
						total++;
					}
					if (parsedCursor) {
						const cmp =
							compareText(ts, parsedCursor.timestamp) ||
							compareText(id, parsedCursor.id);
						if (request.order === "desc" ? cmp >= 0 : cmp <= 0) continue;
					}
					matched.push({
						ts,
						id,
						hydrated: hydrateRetentionArchiveRow(tableSpec, raw) as T,
					});
				}
				if (matched.length > limit + 1) {
					sortPage();
					matched.length = limit + 1;
				}
			}

			sortPage();

			const hasMore = matched.length > limit;
			const page = matched.slice(0, limit);
			const last = page[page.length - 1];
			return {
				rows: page.map((item) => item.hydrated),
				...(filters ? { total } : {}),
				hasMore,
				...(hasMore && last
					? { nextCursor: formatArchiveCursor(last.ts, last.id) }
					: {}),
			};
		},
	};

	return createTenantLogArchiveReader(rawSource, authorize);
}

export function configureApiLogArchive(db: DbClient, env: CloudflareEnv): void {
	const stores = getLogStores(db);
	if (!env.TEDI_R2_BUCKET || stores?.archives?.length) return;
	const archives = [createR2ParquetLogArchiveSource(env.TEDI_R2_BUCKET)];
	if (stores) configureLogArchives(db, archives);
	else configureLogStore(db, env, archives, postgresClientView(db));
}
