import { and, getColumns, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { kernelRuntimeRuns as d1KernelRuntimeRuns } from "../schema/kernel-runtime-runs";
import type { DbClient } from "../client";
import type { DbQueryClient } from "../query-client";
import { coreTable } from "../core-store/client";
import { coreStore, jsonRead, pgTextArray } from "../core-store/dialect";

export type StoreDb = DbClient | DbQueryClient;

export function postgres(db: StoreDb): boolean {
	return coreStore(db) === "postgres";
}

/** SQLite JSON path text bound as a parameter; segments are fixed code paths, never caller SQL. */
function sqliteJsonPath(path: readonly string[]): string {
	return (
		"$" +
		path
			.map((segment) =>
				/^[A-Za-z_][A-Za-z_0-9]*$/.test(segment)
					? "." + segment
					: "." + JSON.stringify(segment),
			)
			.join("")
	);
}

/** `json_type`/`jsonb_typeof` of a whole JSON document expression. */
export function jsonDocumentKind(db: StoreDb, document: SQL): SQL {
	return postgres(db)
		? sql`jsonb_typeof(${document})`
		: sql`json_type(${document})`;
}

/** Empty JSON object literal matching the active store's JSON type. */
export function emptyJsonDocument(db: StoreDb): SQL {
	return postgres(db) ? sql`'{}'::jsonb` : sql`'{}'`;
}

/** A bound JSON value usable as a `json_set`/`jsonb_set` target document. */
export function jsonDocument(db: StoreDb, value: unknown): SQL {
	const text = JSON.stringify(value);
	if (text === undefined) throw new Error("JSON values must be serializable");
	return postgres(db) ? sql`${text}::text::jsonb` : sql`${text}`;
}

/** A JSON literal for `json_set`/`jsonb_set` values. */
export function jsonLiteral(db: StoreDb, value: unknown): SQL {
	const text = JSON.stringify(value);
	if (text === undefined) throw new Error("JSON values must be serializable");
	return postgres(db) ? sql`${text}::text::jsonb` : sql`json(${text})`;
}

/** A scalar string as a JSON value (`json_set` stores text as a JSON string). */
export function jsonStringValue(db: StoreDb, value: SQLWrapper): SQL {
	return postgres(db) ? sql`to_jsonb(${value})` : sql`${value}`;
}

/**
 * `json_set`/`jsonb_set` over path/value pairs applied in order. `base` is the
 * document expression (a column, a bound document, or a CASE expression).
 */
export function jsonSetPaths(
	db: StoreDb,
	base: SQLWrapper,
	pairs: readonly (readonly [path: readonly string[], value: SQL])[],
): SQL {
	if (postgres(db)) {
		let document: SQLWrapper = base;
		for (const [path, value] of pairs)
			document = sql`jsonb_set(${document}, ${pgTextArray(path)}::text[], coalesce(${value}, 'null'::jsonb), true)`;
		return pairs.length ? (document as SQL) : sql`${base}`;
	}
	return sql`json_set(${base}, ${sql.join(
		pairs.flatMap(([path, value]) => [sql`${sqliteJsonPath(path)}`, value]),
		sql`, `,
	)})`;
}

/** `json_remove`/`#-` for one path on a JSON document expression. */
export function jsonRemovePath(
	db: StoreDb,
	document: SQL,
	path: readonly string[],
): SQL {
	return postgres(db)
		? sql`(${document} #- ${pgTextArray(path)}::text[])`
		: sql`json_remove(${document}, ${sqliteJsonPath(path)})`;
}

/** Run-row columns readers select/return; generated columns stay in SQL only. */
export function kernelRunStoredColumns(db: StoreDb) {
	const {
		workItemId: _workItemId,
		targetTediId: _targetTediId,
		...columns
	} = getColumns(coreTable(db, d1KernelRuntimeRuns));
	return columns;
}

/**
 * D1 `work_item_id` is a generated column over `metadata.workItemId`; the
 * Postgres column is a plain NULL, so read the same JSON path there.
 */
export function runWorkItemId(db: StoreDb): SQL {
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	return postgres(db)
		? jsonRead(db, kernelRuntimeRuns.metadata, ["workItemId"])
		: sql`${kernelRuntimeRuns.workItemId}`;
}

/** Same split for the generated `target_tedi_id` column. */
export function runTargetTediId(db: StoreDb): SQL {
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	return postgres(db)
		? jsonRead(db, kernelRuntimeRuns.metadata, [
				"homeDelegation",
				"workOrder",
				"targetTediId",
			])
		: sql`${kernelRuntimeRuns.targetTediId}`;
}

/**
 * `value = strftime('%Y-%m-%dT%H:%M:%fZ', value)`: the text is a canonical ISO
 * instant. Postgres matches the same shape with a regex instead.
 */
export function canonicalIsoInstant(db: StoreDb, value: SQL): SQL {
	return postgres(db)
		? sql`${value} ~ '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$'`
		: sql`${value} = strftime('%Y-%m-%dT%H:%M:%fZ', ${value})`;
}

/**
 * `julianday(value)` as a comparable instant. Postgres casts ISO and
 * `CURRENT_TIMESTAMP`-style text to timestamptz behind a shape guard so a
 * malformed value yields NULL instead of an error.
 */
export function instantSeconds(db: StoreDb, value: SQL): SQL {
	return postgres(db)
		? sql`CASE WHEN ${value} ~ '^\\d{4}-\\d{2}-\\d{2}[T ]\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?(Z)?$' AND pg_input_is_valid((${value})::text, 'timestamptz') THEN extract(epoch FROM (${value})::timestamptz) END`
		: sql`julianday(${value})`;
}
