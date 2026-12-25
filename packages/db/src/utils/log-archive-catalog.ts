/**
 * Catalog of the Parquet chunks one sealed logs database holds for a tenant,
 * table and month. It replaces one receipt object per chunk, and lets a reader
 * open only the chunks a page needs:
 *
 * - tight time bounds per chunk place a page and a date range;
 * - row counts per distinct filter tuple answer filtered totals exactly;
 * - a hash-sorted key object maps an exact ID to its chunks in one range read.
 */

import { retentionPartitionMonth } from "../schema-pg/retention-partitions";
import {
	LOG_ARCHIVE_FORMAT,
	type LogArchiveFilters,
	type LogArchivePartition,
} from "./log-archive";

/** Owner of archived rows that name no organization. */
export const LOG_ARCHIVE_PLATFORM_OWNER = "_platform";

export interface LogArchiveTable {
	/**
	 * Column that names the owning organization. Run files carry only a run ID,
	 * so the converter takes their owners from a separate list.
	 */
	owner?: string;
	/** Column that orders the rows, and that readers bound and page by. */
	time: string;
	/** Columns whose value combinations the catalog counts per chunk. */
	facets: readonly string[];
	/** Columns whose exact values the key object finds, most selective first. */
	keys: readonly string[];
}

/** Tables a sealed logs database is converted from, and what its catalog answers. */
export const LOG_ARCHIVE_TABLES: Readonly<Record<string, LogArchiveTable>> = {
	audit_events: {
		owner: "organization_id",
		time: "timestamp",
		facets: [
			"actor_id",
			"actor_type",
			"action",
			"resource_type",
			"resource_id",
		],
		keys: ["id"],
	},
	external_agent_attributions: {
		owner: "organization_id",
		time: "occurred_at",
		facets: ["principal_id"],
		keys: ["id", "target_id"],
	},
	tedi_runtime_events: {
		owner: "organization_id",
		time: "created_at",
		facets: ["tedi_id", "kind"],
		keys: ["id", "run_id", "conversation_id"],
	},
	kernel_runtime_events: {
		owner: "organization_id",
		time: "created_at",
		facets: ["kind"],
		keys: ["id", "run_id", "conversation_id"],
	},
	skill_run_artifacts: { time: "created_at", facets: [], keys: ["run_id"] },
	tedi_call_costs: {
		owner: "org_id",
		// The cost ledger bounds and pages by the time of the call.
		time: "snapshot_at",
		facets: ["tedi_id", "source", "session_type"],
		keys: ["id"],
	},
	billing_usage_quarantines: {
		owner: "organization_id",
		time: "created_at",
		facets: [],
		keys: ["gateway_log_id"],
	},
	kernel_request_events: {
		owner: "organization_id",
		time: "created_at",
		facets: [],
		keys: ["request_id"],
	},
};

export interface LogArchiveChunk {
	rowCount: number;
	checksum: string;
	/** Inclusive bounds of the rows' timestamps, as readers compare them. */
	min: string;
	max: string;
	/** Row count per facet tuple, as flat `[tuple, count, ...]` pairs. */
	counts: number[];
}

export interface LogArchiveCatalog {
	version: 1;
	table: string;
	ownerId: string;
	month: string;
	/** Encoded ID of the sealed logs partition the rows came from. */
	source: string;
	verifiedAt: string;
	facets: { columns: string[]; tuples: (string | null)[][] };
	keys: {
		columns: string[];
		/** Consecutive ranges of the key object, in hash order. */
		buckets: { bytes: number; checksum: string }[];
	};
	chunks: LogArchiveChunk[];
}

/** Object path without its extension, shared by every archive writer. */
export function logArchiveObjectPath(
	table: string,
	ownerId: string,
	month: string,
	id: string,
): string {
	return `pg-archive/v1/${table}/${encodeURIComponent(ownerId)}/${month}/${encodeURIComponent(id)}`;
}

type CatalogIdentity = Pick<
	LogArchiveCatalog,
	"table" | "ownerId" | "month" | "source"
>;

const catalogPath = (catalog: CatalogIdentity) =>
	logArchiveObjectPath(
		catalog.table,
		catalog.ownerId,
		catalog.month,
		`d1-${catalog.source}`,
	);

export const LOG_ARCHIVE_CATALOG_SUFFIX = ".catalog.json";
export const logArchiveCatalogKey = (catalog: CatalogIdentity) =>
	`${catalogPath(catalog)}${LOG_ARCHIVE_CATALOG_SUFFIX}`;
export const logArchiveKeysKey = (catalog: CatalogIdentity) =>
	`${catalogPath(catalog)}.keys`;

const chunkId = (catalog: CatalogIdentity, position: number) =>
	`d1-${catalog.source}-${catalog.month}-${position}`;
export const logArchiveChunkKey = (
	catalog: CatalogIdentity,
	position: number,
) =>
	`${logArchiveObjectPath(catalog.table, catalog.ownerId, catalog.month, chunkId(catalog, position))}.parquet`;

/** The verified partition a catalog chunk stands for. */
export function logArchiveChunkPartition(
	catalog: LogArchiveCatalog,
	position: number,
): LogArchivePartition {
	const { rowCount, checksum } = catalog.chunks[position]!;
	const id = chunkId(catalog, position);
	const identity = {
		table: catalog.table,
		ownerId: catalog.ownerId,
		month: catalog.month,
		objectKey: logArchiveChunkKey(catalog, position),
		format: LOG_ARCHIVE_FORMAT,
		rowCount,
	};
	return {
		...retentionPartitionMonth(catalog.month),
		...identity,
		id,
		createdAt: catalog.verifiedAt,
		receipt: {
			...identity,
			id: `${id}:${checksum}`,
			partitionId: id,
			checksum,
			verifiedAt: catalog.verifiedAt,
		},
	};
}

/** True when `value` passes one column's filter. */
export function matchesLogArchiveFilter(
	filter: LogArchiveFilters[string],
	value: unknown,
): boolean {
	return (
		(!filter.in || filter.in.includes(value as string)) &&
		!filter.notIn?.includes(value as string)
	);
}

/**
 * Per chunk, the rows that can match `filters`. Exact when the facets cover
 * every filtered column; otherwise only a zero is conclusive.
 */
export function countLogArchiveChunks(
	catalog: LogArchiveCatalog,
	filters: LogArchiveFilters,
): { exact: boolean; counts: number[] } {
	const { columns, tuples } = catalog.facets;
	const filtered = Object.entries(filters);
	const covered = filtered.flatMap(([column, filter]) => {
		const index = columns.indexOf(column);
		return index < 0 ? [] : [{ index, filter }];
	});
	const matching = tuples.map((tuple) =>
		covered.every(({ index, filter }) =>
			matchesLogArchiveFilter(filter, tuple[index]),
		),
	);
	return {
		exact: covered.length === filtered.length,
		counts: catalog.chunks.map(({ counts }) => {
			let total = 0;
			for (let i = 0; i < counts.length; i += 2)
				if (matching[counts[i]!]) total += counts[i + 1]!;
			return total;
		}),
	};
}

/** Each key entry is a 6-byte hash prefix and a 2-byte chunk position. */
export const LOG_ARCHIVE_KEY_BYTES = 8;
/** Text whose SHA-256 identifies one key value. */
export const logArchiveKeyText = (column: string, value: string) =>
	`${column}\u0000${value}`;

/** Bucket of a SHA-256 hex digest; buckets are contiguous in hash order. */
export function logArchiveKeyBucket(hash: string, buckets: number): number {
	return Math.floor((parseInt(hash.slice(0, 8), 16) / 2 ** 32) * buckets);
}

/** Chunk positions recorded for a SHA-256 hex digest in its bucket's bytes. */
export function findLogArchiveKey(bytes: Uint8Array, hash: string): number[] {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const high = parseInt(hash.slice(0, 8), 16);
	const low = parseInt(hash.slice(8, 12), 16);
	const positions: number[] = [];
	for (let i = 0; i < bytes.byteLength; i += LOG_ARCHIVE_KEY_BYTES)
		if (view.getUint32(i) === high && view.getUint16(i + 4) === low)
			positions.push(view.getUint16(i + 6));
	return positions;
}
