/**
 * R2 Parquet archive writer and `LogArchiveSource` reader for Postgres monthly
 * retention partitions.
 *
 * Each dropped Postgres monthly partition writes one verified Parquet object
 * and one matching `.receipt.json` manifest per tenant owner under
 * `pg-archive/v1/<table>/<ownerId>/<YYYY-MM>/<partitionId>.parquet`.
 *
 * Sealed logs databases are converted offline instead
 * (`packages/db/scripts/sealed-log-archive.ts`) into many chunks a month, with
 * one catalog that says which chunks a read has to open.
 *
 * Readers use `createR2ParquetLogArchiveSource(bucket)` (always wrapped with
 * `createTenantLogArchiveReader`) so cross-tenant reads are rejected. A
 * manifest is written last and is the only record that its rows left the
 * database, so a read that needs a missing or altered object fails instead of
 * returning fewer rows.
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
import { readLogPartition } from "@tedix/db/queries/log-partitions";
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
	type LogArchiveFilters,
	type LogArchivePage,
	type LogArchivePartition,
	type LogArchiveRange,
	type LogArchiveReadRequest,
	type LogArchiveReceipt,
	type LogArchiveScope,
	type LogArchiveSource,
	createTenantLogArchiveReader,
	logArchiveRemovalBlocker,
} from "@tedix/db/utils/log-archive";
import {
	countLogArchiveChunks,
	findLogArchiveKey,
	LOG_ARCHIVE_CATALOG_SUFFIX,
	LOG_ARCHIVE_PLATFORM_OWNER,
	LOG_ARCHIVE_TABLES,
	type LogArchiveCatalog,
	logArchiveCatalogKey,
	logArchiveChunkPartition,
	logArchiveKeyBucket,
	logArchiveKeysKey,
	logArchiveKeyText,
	logArchiveObjectPath,
	matchesLogArchiveFilter,
} from "@tedix/db/utils/log-archive-catalog";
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
	return `${logArchiveObjectPath(table, ownerId, month, partitionId)}.parquet`;
}

export function pgArchiveReceiptKey(
	table: string,
	ownerId: string,
	month: string,
	partitionId: string,
): string {
	return `${logArchiveObjectPath(table, ownerId, month, partitionId)}.receipt.json`;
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
	const receiptKey = pgArchiveReceiptKey(
		spec.tableName,
		ownerId,
		partition.month,
		partition.name,
	);
	// A repeated run may hold other rows than the attempt before it. Withdraw
	// that receipt first, or readers fail on it if this run stops halfway.
	await bucket.delete(receiptKey);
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
	const val =
		raw[
			LOG_ARCHIVE_TABLES[tableSpec.tableName]?.time ?? tableSpec.timestamp.name
		];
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

/** One published Parquet object, with its catalog position when it has one. */
interface ArchiveEntry {
	partition: LogArchivePartition;
	catalog?: LogArchiveCatalog;
	position: number;
	/** Every row's timestamp lies in `[lower, upper]`. */
	lower: string;
	upper: string;
}

/** The archive holds rows this read needs but cannot return. */
function unreadable(key: string, reason: string): Error {
	return new Error(`Log archive object ${reason}: ${key}`);
}

function parseReceiptManifest(
	key: string,
	scope: LogArchiveScope,
	text: string,
): ArchiveEntry[] {
	const parsed = JSON.parse(text) as LogArchivePartition;
	if (
		parsed?.table !== scope.table ||
		parsed.ownerId !== scope.ownerId ||
		!/^\d{4}-(0[1-9]|1[0-2])$/.test(parsed.month) ||
		key !==
			pgArchiveReceiptKey(
				scope.table,
				scope.ownerId,
				parsed.month,
				parsed.id,
			) ||
		parsed.objectKey !==
			pgArchiveObjectKey(scope.table, scope.ownerId, parsed.month, parsed.id)
	)
		throw unreadable(key, "does not match its path");
	return [
		{ partition: parsed, position: 0, lower: parsed.from, upper: parsed.to },
	];
}

function parseCatalog(
	key: string,
	scope: LogArchiveScope,
	text: string,
): ArchiveEntry[] {
	const catalog = JSON.parse(text) as LogArchiveCatalog;
	if (
		catalog.version !== 1 ||
		catalog.table !== scope.table ||
		catalog.ownerId !== scope.ownerId ||
		logArchiveCatalogKey(catalog) !== key
	)
		throw unreadable(key, "does not match its path");
	return catalog.chunks.map(({ min, max }, position) => ({
		partition: logArchiveChunkPartition(catalog, position),
		catalog,
		position,
		lower: min,
		upper: max,
	}));
}

/**
 * Create a tenant-enforced `LogArchiveSource` backed by R2 Parquet partitions
 * written by `writeR2ParquetArchivePartition` or the sealed-database converter.
 *
 * `attachedPartitions` lists the logs databases the caller still reads. Their
 * converted archives stay out of use until the binding is removed, so the same
 * rows are not counted twice and an unfinished upload cannot fail a read.
 */
export function createR2ParquetLogArchiveSource(
	bucket: R2Bucket,
	attachedPartitions: () => Promise<readonly string[]> = async () => [],
	authorize: LogArchiveAuthorizer = () => {},
): LogArchiveSource {
	// Every page lists the directory again, so new archives show at once. Only
	// the parsed manifests are kept, by version, for a request's later pages.
	const manifests = new Map<string, Promise<ArchiveEntry[]>>();

	const readManifest = (
		{ key, etag }: Pick<R2Object, "key" | "etag">,
		scope: LogArchiveScope,
	): Promise<ArchiveEntry[]> => {
		const version = `${key}\u0000${etag}`;
		let entries = manifests.get(version);
		if (!entries) {
			entries = (async () => {
				const object = await bucket.get(key);
				if (!object) throw unreadable(key, "is missing");
				const parse = key.endsWith(LOG_ARCHIVE_CATALOG_SUFFIX)
					? parseCatalog
					: parseReceiptManifest;
				const parsed = parse(key, scope, await object.text());
				for (const { partition } of parsed) {
					const blocker = logArchiveRemovalBlocker(partition);
					if (blocker) throw unreadable(key, `is not valid (${blocker})`);
				}
				return parsed;
			})();
			manifests.set(version, entries);
			entries.catch(() => manifests.delete(version));
		}
		return entries;
	};

	const listEntries = async (
		scope: LogArchiveScope,
		range: LogArchiveRange = {},
	): Promise<{ entries: ArchiveEntry[]; storedKeys: Set<string> }> => {
		const prefix = `${PG_ARCHIVE_PREFIX}${scope.table}/${encodeURIComponent(scope.ownerId)}/`;
		const entries: ArchiveEntry[] = [];
		const storedKeys = new Set<string>();
		let attached: readonly string[] | undefined;
		let cursor: string | undefined;
		do {
			const listed = await bucket.list({ prefix, cursor });
			const objects: R2Object[] = [];
			for (const object of listed.objects) {
				const { key } = object;
				storedKeys.add(key);
				const month = key.slice(prefix.length, prefix.length + 7);
				if (
					(range.from && month < range.from.slice(0, 7)) ||
					(range.to && month > range.to.slice(0, 7))
				)
					continue;
				if (key.endsWith(LOG_ARCHIVE_CATALOG_SUFFIX)) {
					attached ??= await attachedPartitions();
					const inUse = attached.some(
						(id) =>
							key ===
							logArchiveCatalogKey({
								...scope,
								month,
								source: encodeURIComponent(id),
							}),
					);
					if (inUse) continue;
				} else if (!key.endsWith(".receipt.json")) continue;
				objects.push(object);
			}
			for (let i = 0; i < objects.length; i += 16)
				entries.push(
					...(
						await Promise.all(
							objects
								.slice(i, i + 16)
								.map((object) => readManifest(object, scope)),
						)
					).flat(),
				);
			cursor = listed.truncated ? listed.cursor : undefined;
		} while (cursor);
		return {
			entries: entries.filter(
				({ partition }) =>
					!(range.to && partition.from >= range.to) &&
					!(range.from && partition.to <= range.from),
			),
			storedKeys,
		};
	};

	/** Chunks a catalog's key object records for the filtered IDs, or null when it has none to look up. */
	const findKeyedChunks = async (
		catalog: LogArchiveCatalog,
		filters: LogArchiveFilters,
	): Promise<Set<number> | null> => {
		const { columns, buckets } = catalog.keys;
		const column = columns.find((name) => filters[name]?.in);
		if (column === undefined) return null;
		const wanted = new Map<number, string[]>();
		for (const value of new Set(filters[column]!.in)) {
			const hash = await sha256Hex(logArchiveKeyText(column, value));
			const index = logArchiveKeyBucket(hash, buckets.length);
			if (!buckets[index]?.bytes) continue;
			wanted.set(index, [...(wanted.get(index) ?? []), hash]);
		}
		const positions = await Promise.all(
			[...wanted].map(async ([index, hashes]) => {
				const { bytes: length, checksum } = buckets[index]!;
				const offset = buckets
					.slice(0, index)
					.reduce((sum, { bytes }) => sum + bytes, 0);
				const key = logArchiveKeysKey(catalog);
				const object = await bucket.get(key, { range: { offset, length } });
				const bytes = object && new Uint8Array(await object.arrayBuffer());
				// A damaged index must not read as "no such row".
				if (!bytes || `sha256:${await sha256Hex(bytes)}` !== checksum)
					throw new Error(`Log archive keys do not match: ${key}`);
				return hashes.flatMap((hash) => findLogArchiveKey(bytes, hash));
			}),
		);
		return new Set(positions.flat());
	};

	/** Rows of each entry that can match, or undefined when only its data can tell. */
	const countMatches = async (
		entries: readonly ArchiveEntry[],
		filters: LogArchiveFilters,
	) => {
		if (Object.keys(filters).length === 0)
			return (entry: ArchiveEntry): number | undefined =>
				entry.partition.rowCount;
		const catalogs = new Set(
			entries.flatMap(({ catalog }) => (catalog ? [catalog] : [])),
		);
		const answers = new Map(
			await Promise.all(
				[...catalogs].map(
					async (catalog) =>
						[
							catalog,
							{
								...countLogArchiveChunks(catalog, filters),
								keyed: await findKeyedChunks(catalog, filters),
							},
						] as const,
				),
			),
		);
		return ({ catalog, position }: ArchiveEntry): number | undefined => {
			const answer = catalog && answers.get(catalog);
			if (!answer) return undefined;
			if (answer.keyed && !answer.keyed.has(position)) return 0;
			const count = answer.counts[position]!;
			return answer.exact || count === 0 ? count : undefined;
		};
	};

	const rawSource: LogArchiveSource = {
		async listPartitions(scope, range) {
			return (await listEntries(scope, range)).entries
				.map(({ partition }) => partition)
				.sort(
					(a, b) => a.month.localeCompare(b.month) || a.id.localeCompare(b.id),
				);
		},
		async receipt(partition) {
			const entry = (await listEntries(partition, partition)).entries.find(
				(candidate) => candidate.partition.id === partition.id,
			);
			return entry?.partition.receipt ?? null;
		},
		async readPage<T = Record<string, unknown>>(
			request: LogArchiveReadRequest,
		): Promise<LogArchivePage<T>> {
			const tableSpec = getD1RetentionTableSpec(request.table);
			const sealedSpec = LOG_ARCHIVE_TABLES[request.table];
			// Sealed logs databases also hold tables that core cannot partition,
			// because their unique keys omit the time column.
			const partSpec =
				getRetentionPartitionSpec(request.table) ??
				(sealedSpec && {
					boundType: "text" as const,
					tenantScope: "organization" as const,
					ownerColumn: sealedSpec.owner,
				});
			if (!tableSpec || !partSpec) return { rows: [], hasMore: false };

			const fromBound = normalizeBoundForCompare(partSpec, request.from);
			const toBound = normalizeBoundForCompare(partSpec, request.to);
			const requested =
				request.partitionIds && new Set<string>(request.partitionIds);
			const { entries, storedKeys } = await listEntries(request, {
				from: fromBound,
				to: toBound,
			});
			const selected = entries.filter(
				({ partition, lower, upper }) =>
					(!requested || requested.has(partition.id)) &&
					!(toBound && lower > toBound) &&
					!(fromBound && upper < fromBound),
			);
			if (selected.length === 0) return { rows: [], hasMore: false };

			const desc = request.order === "desc";
			// In this order, no later object can hold a row before `upper` (`lower`
			// when ascending) of the one at hand, so a full page ends the scan.
			selected.sort(
				(a, b) =>
					(desc
						? compareLogText(b.upper, a.upper)
						: compareLogText(a.lower, b.lower)) ||
					compareLogText(a.partition.id, b.partition.id),
			);

			const parsedCursor = parseArchiveCursor(request.cursor);
			const limit = Math.max(0, request.limit);
			const matched: Array<{
				ts: string;
				id: string;
				raw: Record<string, JsonValue>;
			}> = [];
			const filters = request.filters ?? {};
			const conditions = Object.entries(filters);
			const matchesIn = await countMatches(selected, filters);
			let total = 0;
			const compareText =
				request.binaryIdOrder || request.table === "kernel_runtime_events"
					? compareLogText
					: (a: string, b: string) => a.localeCompare(b);

			const sign = desc ? -1 : 1;
			const sortPage = () =>
				matched.sort(
					(a, b) => sign * (compareText(a.ts, b.ts) || compareText(a.id, b.id)),
				);
			for (const entry of selected) {
				const { partition: part, lower, upper } = entry;
				const matches = matchesIn(entry);
				if (matches === 0) continue;
				// A page is settled once its lookahead row precedes everything left.
				const lookahead = matched[limit];
				const settled =
					lookahead !== undefined &&
					(desc ? upper < lookahead.ts : lower > lookahead.ts);
				const beforeCursor =
					parsedCursor !== null &&
					(desc
						? lower > parsedCursor.timestamp
						: upper < parsedCursor.timestamp);
				if (!request.withTotal) {
					if (settled) break;
					if (beforeCursor) continue;
				}
				// From here on the answer includes this object's rows, opened or not.
				if (!storedKeys.has(part.objectKey))
					throw unreadable(part.objectKey, "is missing");
				const expected =
					(!fromBound || lower >= fromBound) && (!toBound || upper <= toBound)
						? matches
						: undefined;
				if (expected !== undefined && (settled || beforeCursor)) {
					total += expected;
					continue;
				}

				const obj = await bucket.get(part.objectKey);
				if (!obj) throw unreadable(part.objectKey, "is missing");
				const bytes = new Uint8Array(await obj.arrayBuffer());
				if (part.receipt?.checksum !== `sha256:${await sha256Hex(bytes)}`)
					throw unreadable(part.objectKey, "does not match its checksum");

				const decoded = decodeParquet(bytes);
				if (decoded.rows.length !== part.rowCount)
					throw unreadable(part.objectKey, "does not match its row count");
				let found = 0;
				for (const raw of decoded.rows) {
					if (
						partSpec.tenantScope === "organization" &&
						partSpec.ownerColumn &&
						(raw[partSpec.ownerColumn] ?? LOG_ARCHIVE_PLATFORM_OWNER) !==
							request.ownerId
					)
						throw new Error("Archive row does not match its organization");
					const ts = rowTimestampComparable(tableSpec, raw);
					const id = String(raw.id ?? "");
					if (fromBound && ts < fromBound) continue;
					if (toBound && ts > toBound) continue;
					if (
						!conditions.every(([column, filter]) =>
							matchesLogArchiveFilter(filter, raw[column]),
						)
					)
						continue;
					found++;
					if (parsedCursor) {
						const cmp =
							compareText(ts, parsedCursor.timestamp) ||
							compareText(id, parsedCursor.id);
						if (desc ? cmp >= 0 : cmp <= 0) continue;
					}
					matched.push({ ts, id, raw });
				}
				if (expected !== undefined && found !== expected)
					throw unreadable(part.objectKey, "does not match its catalog");
				total += found;
				if (matched.length > limit) {
					sortPage();
					matched.length = limit + 1;
				}
			}

			sortPage();

			const hasMore = matched.length > limit;
			const page = matched.slice(0, limit);
			const last = page[page.length - 1];
			return {
				rows: page.map(
					({ raw }) => hydrateRetentionArchiveRow(tableSpec, raw) as T,
				),
				...(request.withTotal ? { total } : {}),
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
	const attachedPartitions = async () => {
		const rows = await Promise.all(
			(getLogStores(db)?.partitions ?? []).map((partition) =>
				readLogPartition(partition.db),
			),
		);
		return rows.flatMap((row) => (row ? [row.id] : []));
	};
	const archives = [
		createR2ParquetLogArchiveSource(env.TEDI_R2_BUCKET, attachedPartitions),
	];
	if (stores) configureLogArchives(db, archives);
	else configureLogStore(db, env, archives, postgresClientView(db));
}
