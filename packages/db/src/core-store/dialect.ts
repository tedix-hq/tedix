import {
	inArray,
	sql,
	type SQL,
	type SQLWrapper,
	type Table,
} from "drizzle-orm";
import { chunkForBoundParams } from "../utils/batch";

export type CoreStore = "d1" | "postgres";
const stores = new WeakMap<object, CoreStore>();
export function registerCoreStore(db: object, store: CoreStore): void {
	stores.set(db, store);
}
export function coreStore(db: object): CoreStore {
	return stores.get(db) ?? "d1";
}

/** Prefix ranges need byte ordering; D1 text already defaults to BINARY. */
export function byteOrderedText(db: object, column: SQLWrapper): SQL {
	return coreStore(db) === "postgres"
		? sql`${column} COLLATE "C"`
		: sql`${column}`;
}

/**
 * SQLite's unary plus makes a term unusable for index selection. Postgres has
 * no such hint and reads `+text_column` as a missing operator, so every hint
 * goes through here; `lint:db-access` rejects a literal `sql\`+${...}\`` elsewhere.
 */
export function sqliteIndexHint(db: object, column: SQLWrapper): SQL {
	return coreStore(db) === "postgres"
		? sql`${column}`
		: sqliteOnlyIndexHint(column);
}

/** For DDL and predicates that only ever run on SQLite/D1, where no `db` is at hand. */
export function sqliteOnlyIndexHint(column: SQLWrapper): SQL {
	return sql`+${column}`;
}

/** Tables using this selector must have an identity sequence on Postgres. */
export function insertionSequence(db: object, table: Table): SQL<number> {
	return coreStore(db) === "postgres"
		? sql<number>`${table}.sequence`.mapWith(Number)
		: sql<number>`${table}.rowid`;
}

/** Literal paths retain SQLite expression-index matching; only data values are bound. */
function sqliteJsonPath(path: readonly string[]): SQL {
	const value =
		"$" +
		path
			.map((segment) =>
				/^[A-Za-z_][A-Za-z_0-9]*$/.test(segment)
					? "." + segment
					: "." + JSON.stringify(segment),
			)
			.join("");
	return sql.raw("'" + value.replaceAll("'", "''") + "'");
}

/** Paths are segments, never caller-supplied SQL or a JSONPath expression. */
export function jsonRead(
	db: object,
	column: SQLWrapper,
	path: readonly string[],
	kind: "text" | "number" | "boolean" | "json" = "text",
): SQL {
	if (!path.length) throw new Error("A JSON path needs at least one segment");
	if (coreStore(db) === "d1")
		return sql`json_extract(${column}, ${sqliteJsonPath(path)})`;
	// Inline the constant path, as the SQLite branch does: a bind parameter
	// gives each use its own placeholder, so Postgres treats the same read in
	// SELECT and GROUP BY as different expressions (error 42803).
	const pathLiteral = sql.raw(`'${pgTextArray(path).replaceAll("'", "''")}'`);
	const value = sql`${column} ${kind === "json" ? sql`#>` : sql`#>>`} ${pathLiteral}::text[]`;
	if (kind === "number" || kind === "boolean") {
		const jsonType = kind === "number" ? "number" : "boolean";
		const typed = sql`CASE WHEN jsonb_typeof(${column} #> ${pathLiteral}::text[]) = ${jsonType} THEN ${kind === "number" ? sql`(${value})::numeric` : sql`(${value})::boolean`} END`;
		// Decode selected numbers without reducing numeric precision inside SQL.
		return kind === "number" ? typed.mapWith(Number) : typed;
	}
	return value;
}
/** SQL NULL means absent; JSON null retains its own type. */
export function jsonType(
	db: object,
	column: SQLWrapper,
	path: readonly string[],
): SQL {
	if (coreStore(db) === "postgres")
		return sql`jsonb_typeof(${jsonRead(db, column, path, "json")})`;
	const kind = sql`json_type(${column}, ${sqliteJsonPath(path)})`;
	return sql`CASE ${kind} WHEN 'text' THEN 'string' WHEN 'integer' THEN 'number' WHEN 'real' THEN 'number' WHEN 'true' THEN 'boolean' WHEN 'false' THEN 'boolean' ELSE ${kind} END`;
}
export function jsonWrite(
	db: object,
	column: SQLWrapper,
	path: readonly string[],
	value: unknown,
): SQL {
	if (!path.length) throw new Error("A JSON path needs at least one segment");
	const json = JSON.stringify(value);
	if (json === undefined) throw new Error("JSON values must be serializable");
	if (coreStore(db) === "d1")
		return sql`json_set(coalesce(${column}, '{}'), ${sqliteJsonPath(path)}, json(${json}))`;
	let document = sql`coalesce(${column}, '{}'::jsonb)`;
	for (let length = 1; length < path.length; length++) {
		const prefix = pgTextArray(path.slice(0, length));
		document = sql`jsonb_set(${document}, ${prefix}::text[], coalesce(${column} #> ${prefix}::text[], '{}'::jsonb), true)`;
	}
	return sql`jsonb_set(${document}, ${pgTextArray(path)}::text[], ${json}::text::jsonb, true)`;
}
/** One bound array on Postgres; one bound JSON set on D1 (including empty sets). */
export function anyIds(
	db: object,
	column: SQLWrapper,
	ids: readonly string[],
): SQL {
	return coreStore(db) === "postgres"
		? sql`${column} = ANY(${pgTextArray(ids)}::text[])`
		: sql`${column} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`;
}

/** One predicate per statement. D1 can seek the ID index with a bound IN list. */
export function indexedIdPredicates(
	db: object,
	column: SQLWrapper,
	ids: readonly string[],
): SQL[] {
	if (!ids.length) return [];
	if (coreStore(db) === "postgres") return [anyIds(db, column, ids)];
	return chunkForBoundParams([...new Set(ids)], 100).map((chunk) =>
		inArray(sql`${column}`, chunk),
	);
}

export function pgTextArray(values: readonly string[]): string {
	return `{${values.map((value) => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`).join(",")}}`;
}
export function unixTime(db: object, value: SQLWrapper): SQL {
	return coreStore(db) === "postgres"
		? sql`floor(extract(epoch FROM ${value}::timestamptz))::bigint`
		: sql`unixepoch(${value})`;
}
export function dateTime(db: object, epoch: SQLWrapper): SQL {
	return coreStore(db) === "postgres"
		? sql`to_timestamp(${epoch})`
		: sql`datetime(${epoch}, 'unixepoch')`;
}
/** An audit-style timestamp column: whole epoch seconds on D1, timestamptz on Postgres.
 * INSERT…SELECT cannot cast a bound number or text to timestamptz implicitly. */
export function epochTimestamp(db: object, iso: string): SQL {
	const seconds = Math.floor(Date.parse(iso) / 1000);
	return coreStore(db) === "postgres"
		? sql`to_timestamp(${seconds})`
		: sql`${seconds}`;
}
export function containsText(
	db: object,
	column: SQLWrapper,
	text: string,
): SQL {
	return coreStore(db) === "postgres"
		? sql`strpos(${column}, ${text}) > 0`
		: sql`instr(${column}, ${text}) > 0`;
}
/** SQLite LIKE folds ASCII only. Do the same on Postgres, without locale-specific ILIKE. */
export function likeText(db: object, column: SQLWrapper, pattern: string): SQL {
	return coreStore(db) === "postgres"
		? sql`translate(${column}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') LIKE translate(${pattern}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') ESCAPE ''`
		: sql`${column} LIKE ${pattern}`;
}
export function booleanValue(db: object, value: boolean): SQL {
	return coreStore(db) === "postgres"
		? sql`${value}::boolean`
		: sql`${value ? 1 : 0}`;
}
/** Both builders use .onConflictDoUpdate({ target, set }) and .returning(...).
 * Count RETURNING rows for conditional writes instead of connection-local changes(). */
export function changedRows(rows: readonly unknown[]): number {
	return rows.length;
}

/** Bind serialized JSON as text so postgres.js does not JSON-encode it again. */
export function jsonParameter(db: object, value: unknown): SQL {
	const text = JSON.stringify(value);
	if (text === undefined) throw new Error("JSON values must be serializable");
	return coreStore(db) === "postgres"
		? sql`${text}::text::jsonb`
		: sql`${text}`;
}
