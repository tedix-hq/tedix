import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { inArray, sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { anyIds } from "../core-store/pg-sql";
import type { DbQueryClient } from "../query-client";
import { auditMetadataRefs } from "../schema-pg/tables/platform";
import { chunkForBoundParams } from "../utils/batch";
import type { D1RetentionTableSpec } from "./d1-retention-tables";
import { D1RetentionRow, tableColumnNames } from "./d1-retention-rows";

// ============================================================================
// Copy to the logs database (`move_to_logs_db`)
// ============================================================================

/** The text primary key every logs-database table carries. */
const LOGS_ID_COLUMN = "id";

/**
 * JSON characters one copy statement carries in its single bound parameter. A row
 * larger than this is copied alone with one bound parameter per column.
 */
export const D1_LOGS_COPY_STATEMENT_BYTES = 256 * 1024;

/** JSON characters one logs-database batch carries; a larger page takes more batches. */
const D1_LOGS_COPY_BATCH_BYTES = 1024 * 1024;

function rowValue(row: D1RetentionRow, column: string): JsonValue {
	const value = row[column];
	return value === undefined ? null : value;
}

/**
 * Make audit copies and archives independent of the source's dictionary.
 * Keep the original fingerprint: deletion must still compare the compact source.
 * No destination dictionary is needed, including after logs-store rotation.
 */
export async function expandD1RetentionAuditRefs(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	rows: D1RetentionRow[],
): Promise<D1RetentionRow[]> {
	if (tableSpec.tableName !== "audit_events") return rows;
	const pending = rows.map((row) => {
		if (typeof row.metadata !== "string") return null;
		let metadata: Record<string, JsonValue> | null;
		try {
			metadata = JSON.parse(row.metadata);
		} catch {
			throw new Error(`Invalid audit metadata JSON: ${row.id}`);
		}
		if (!metadata || metadata._r === undefined) return null;
		const refs = metadata._r;
		if (typeof refs !== "object" || refs === null || Array.isArray(refs))
			throw new Error(`Invalid audit metadata references: ${row.id}`);
		return { row, metadata, refs };
	});
	const byOrganization = new Map<string, Set<string>>();
	for (const item of pending) {
		if (!item) continue;
		const organizationId = String(item.row.organization_id);
		const refs = byOrganization.get(organizationId) ?? new Set<string>();
		for (const key of ["a", "c"]) {
			const ref = item.refs[key];
			if (ref === undefined) continue;
			if (typeof ref !== "string")
				throw new Error(`Invalid audit metadata reference: ${item.row.id}`);
			refs.add(ref);
		}
		byOrganization.set(organizationId, refs);
	}
	const mappings = new Map<string, typeof auditMetadataRefs.$inferSelect>();
	for (const [organizationId, refs] of byOrganization) {
		if (refs.size === 0) continue;
		const found = await db.select().from(auditMetadataRefs)
			.where(sql`${auditMetadataRefs.organizationId} = ${organizationId}
				AND ${anyIds(auditMetadataRefs.ref, [...refs])}`);
		for (const mapping of found)
			mappings.set(`${organizationId}\0${mapping.ref}`, mapping);
	}
	return rows.map((row, index) => {
		const item = pending[index];
		if (!item) return row;
		const metadata = { ...item.metadata };
		const refs = { ...item.refs };
		for (const [refKey, key, kind] of [
			["a", "appId", "app"],
			["c", "clientId", "client"],
		] as const) {
			const ref = refs[refKey];
			if (ref === undefined) continue;
			const mapping = mappings.get(`${row.organization_id}\0${ref}`);
			if (!mapping || mapping.kind !== kind)
				throw new Error(`Missing audit metadata reference: ${ref}`);
			if (metadata[key] !== undefined && metadata[key] !== mapping.value)
				throw new Error(`Conflicting audit metadata reference: ${ref}`);
			metadata[key] = mapping.value;
			delete refs[refKey];
		}
		if (Object.keys(refs).length === 0) delete metadata._r;
		else metadata._r = refs;
		return { ...row, metadata: JSON.stringify(metadata) };
	});
}

export interface D1LogsCopyStatement {
	query: SQL;
	/** JSON characters the statement binds, for batch sizing. */
	bytes: number;
}

/**
 * `INSERT OR IGNORE` statements that copy raw rows (as `readD1RetentionPage`
 * returned them, JSON columns still text) into the logs database. Rows travel
 * as one JSON array parameter per statement, each row a positional array of
 * column values, expanded with `json_each`. Insert-or-ignore makes a resumed
 * run idempotent: a row copied before a crash is left as it is, and the
 * read-back check still compares it with the source.
 */
export function buildD1LogsCopyStatements(
	tableSpec: D1RetentionTableSpec,
	rows: readonly D1RetentionRow[],
): D1LogsCopyStatement[] {
	const columns = tableColumnNames(tableSpec);
	const columnList = sql.join(
		columns.map((name) => sql.identifier(name)),
		sql`, `,
	);
	const extract = sql.join(
		columns.map((_, index) => sql.raw(`json_extract(value, '$[${index}]')`)),
		sql`, `,
	);
	const statements: D1LogsCopyStatement[] = [];
	let group: string[] = [];
	let groupBytes = 0;
	const flush = () => {
		if (group.length === 0) return;
		const json = `[${group.join(",")}]`;
		statements.push({
			query: sql`INSERT OR IGNORE INTO ${tableSpec.table} (${columnList}) SELECT ${extract} FROM json_each(${json})`,
			bytes: json.length,
		});
		group = [];
		groupBytes = 0;
	};
	for (const row of rows) {
		const values = columns.map((name) => rowValue(row, name));
		const json = JSON.stringify(values);
		if (json.length > D1_LOGS_COPY_STATEMENT_BYTES) {
			// Bound column by column: no single parameter grows past the value itself.
			statements.push({
				query: sql`INSERT OR IGNORE INTO ${tableSpec.table} (${columnList}) VALUES (${sql.join(
					values.map((value) => sql`${value}`),
					sql`, `,
				)})`,
				bytes: json.length,
			});
			continue;
		}
		if (groupBytes + json.length > D1_LOGS_COPY_STATEMENT_BYTES) flush();
		group.push(json);
		groupBytes += json.length + 1;
	}
	flush();
	return statements;
}

/**
 * Copy rows into the logs database and read them back by id. The read-back
 * rides the last copy batch (one round trip for a typical page), so it sees
 * exactly what the committed batch wrote. Returns the logs rows keyed by id
 * for `verifyD1LogsCopy`.
 */
export async function copyD1RetentionRowsToLogs(
	logsDb: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	rows: readonly D1RetentionRow[],
	observation?: { before: Set<string> | null },
): Promise<Map<string, Record<string, JsonValue>>> {
	const id = sql.identifier(LOGS_ID_COLUMN);
	// D1 seeks the id index with a bound IN list, at most 100 ids a statement.
	const cohorts = chunkForBoundParams(
		[...new Set(rows.map(d1RetentionRowId))],
		100,
	).map((ids) => inArray(sql`${id}`, ids));
	if (!cohorts.length) {
		if (observation?.before === null) observation.before = new Set();
		return new Map();
	}
	const batches: D1LogsCopyStatement[][] = [[]];
	let batchBytes = 0;
	for (const statement of buildD1LogsCopyStatements(tableSpec, rows)) {
		const current = batches[batches.length - 1] ?? [];
		if (
			current.length > 0 &&
			batchBytes + statement.bytes > D1_LOGS_COPY_BATCH_BYTES
		) {
			batches.push([statement]);
			batchBytes = statement.bytes;
		} else {
			current.push(statement);
			batchBytes += statement.bytes;
		}
	}
	let copied: Array<Record<string, JsonValue>> = [];
	for (const [index, batch] of batches.entries()) {
		const measureBefore = index === 0 && observation?.before === null;
		const readBack = index === batches.length - 1;
		// Both observations ride the existing copy batches. Keep the first
		// successful baseline if a subsequent batch is retried.
		const queries: BatchItem<"sqlite">[] = batch.map((statement) =>
			logsDb.run(statement.query),
		);
		if (measureBefore)
			queries.unshift(
				...cohorts.map((cohort) =>
					logsDb
						.select({ id: sql<string>`${id}`.as("id") })
						.from(tableSpec.table)
						.where(cohort),
				),
			);
		if (readBack)
			queries.push(
				...cohorts.map((cohort) =>
					logsDb.all<Record<string, JsonValue>>(
						sql`SELECT * FROM ${tableSpec.table} WHERE ${cohort}`,
					),
				),
			);
		const [first, ...rest] = queries;
		if (!first) continue;
		const results = await logsDb.batch([first, ...rest]);
		if (measureBefore && observation) {
			observation.before = new Set(
				(results.slice(0, cohorts.length) as Array<Array<{ id: string }>>)
					.flat()
					.map(({ id }) => id),
			);
		}
		if (readBack)
			copied = (
				results.slice(-cohorts.length) as Array<
					Array<Record<string, JsonValue>>
				>
			).flat();
	}
	return new Map(copied.map((row) => [String(row[LOGS_ID_COLUMN]), row]));
}

export interface D1LogsCopyVerification {
	/** Source ids with no row in the logs database. */
	missing: string[];
	/**
	 * Source ids whose logs-database row differs in at least one column. A
	 * mismatch is a divergent earlier copy retention must never rewrite — the
	 * caller archives the source row to R2 before deleting it, so both
	 * versions survive in different stores.
	 */
	mismatched: string[];
	/** Columns that differ, keyed by mismatched id, for repair evidence. */
	divergentColumns: Record<string, string[]>;
}

/** Every source column must read back identical from the logs database. */
export function verifyD1LogsCopy(
	tableSpec: D1RetentionTableSpec,
	source: readonly D1RetentionRow[],
	copied: ReadonlyMap<string, Record<string, JsonValue>>,
): D1LogsCopyVerification {
	const columns = tableColumnNames(tableSpec);
	const result: D1LogsCopyVerification = {
		missing: [],
		mismatched: [],
		divergentColumns: {},
	};
	for (const row of source) {
		const id = String(rowValue(row, LOGS_ID_COLUMN));
		const copy = copied.get(id);
		if (!copy) {
			result.missing.push(id);
			continue;
		}
		const divergent = columns.filter(
			(column) => rowValue(row, column) !== (copy[column] ?? null),
		);
		if (divergent.length > 0) {
			result.mismatched.push(id);
			result.divergentColumns[id] = divergent;
		}
	}
	return result;
}

/** The source id of a raw retention row. */
export function d1RetentionRowId(row: D1RetentionRow): string {
	return String(rowValue(row, LOGS_ID_COLUMN));
}
