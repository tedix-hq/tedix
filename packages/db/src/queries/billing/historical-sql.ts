/** Dialect helpers for historical exposure fences on D1 and Postgres. */
import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import {
	coreStore,
	jsonParameter,
	jsonRead,
	jsonType,
	pgTextArray,
} from "../../core-store/dialect";

export const postgres = (db: object) => coreStore(db) === "postgres";
/** julianday() instant: Postgres compares tz-normalized timestamptz values. */
export function instant(db: object, value: string | number | SQLWrapper): SQL {
	const v = typeof value === "object" ? value : sql`${value}`;
	return postgres(db)
		? sql`CASE WHEN pg_input_is_valid(${v}, 'timestamp with time zone') THEN CASE WHEN ${v} ~ '(Z|[+-][0-9]{2}:[0-9]{2})$' THEN ${v}::timestamptz ELSE ${v}::timestamp AT TIME ZONE 'UTC' END END`
		: sql`julianday(${v})`;
}
export function nowInstant(db: object): SQL {
	return postgres(db) ? sql`now()` : sql`julianday('now')`;
}
/** julianday('now')+seconds/86400 on D1; now() + seconds on Postgres. */
export function nowPlusSeconds(db: object, seconds: number): SQL {
	return postgres(db)
		? sql`now() + ${seconds}::float8 * interval '1 second'`
		: sql`julianday('now')+${seconds}/86400.0`;
}
/** False in a boolean CASE branch: Postgres cannot mix boolean and integer branches. */
export function never(db: object): SQL {
	return postgres(db) ? sql`false` : sql`0`;
}
/** SQLite `IS` null-safe equality; Postgres spells it IS NOT DISTINCT FROM. */
export function isSame(db: object, left: SQLWrapper, right: SQLWrapper): SQL {
	return postgres(db)
		? sql`${left} IS NOT DISTINCT FROM ${right}`
		: sql`${left} IS ${right}`;
}
/** SQLite `IS NOT` null-safe inequality; Postgres spells it IS DISTINCT FROM. */
export function isDifferent(
	db: object,
	left: SQLWrapper,
	right: SQLWrapper,
): SQL {
	return postgres(db)
		? sql`${left} IS DISTINCT FROM ${right}`
		: sql`${left} IS NOT ${right}`;
}
/** json_extract text on D1; #>> text on Postgres (NULL for absent and JSON null). */
export function jget(
	db: object,
	doc: SQLWrapper,
	path: readonly string[],
	kind: "text" | "number" | "json" = "text",
): SQL {
	return jsonRead(db, doc, path, kind);
}
/** json_type normalized to Postgres jsonb_typeof vocabulary on both stores. */
export function jtype(
	db: object,
	doc: SQLWrapper,
	path: readonly string[],
): SQL {
	return jsonType(db, doc, path);
}
/** SQLite json_type 'integer' excludes reals; Postgres jsonb keeps the literal text. */
export function jinteger(
	db: object,
	doc: SQLWrapper,
	path: readonly string[],
): SQL {
	if (!postgres(db))
		return sql`json_type(${doc}, ${`$.${path.join(".")}`}) = 'integer'`;
	return sql`(jsonb_typeof(${doc} #> ${pgTextArray(path)}::text[]) = 'number' AND (${doc} #>> ${pgTextArray(path)}::text[]) ~ '^-?[0-9]+$')`;
}
/** json_valid: Postgres payload columns are jsonb and always valid. */
export function jvalid(db: object, doc: SQLWrapper): SQL {
	return postgres(db)
		? sql`pg_input_is_valid(${doc}::text, 'jsonb')`
		: sql`json_valid(${doc})`;
}
/** json(<doc|doc#path>) = json(bound): canonical JSON equality on both stores. */
export function jeq(
	db: object,
	doc: SQLWrapper,
	path: readonly string[] | null,
	right: unknown,
): SQL {
	const left = path ? jget(db, doc, path, "json") : doc;
	return postgres(db)
		? sql`${left} = ${jsonParameter(db, right)}`
		: sql`json(${left}) = json(${JSON.stringify(right)})`;
}
