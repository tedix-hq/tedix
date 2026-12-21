/** Dialect JSON and timestamp SQL helpers for workstation cost coverage. */

import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreStore, jsonType } from "../../core-store/dialect";

export const postgres = (db: object) => coreStore(db) === "postgres";
/** json_type normalized to jsonb_typeof vocabulary on both stores. */
export function jtype(
	db: object,
	doc: SQLWrapper,
	path: readonly string[],
): SQL {
	return jsonType(db, doc, path);
}
/** json_valid + object guard producing a jsonb/text document on both stores. */
export function jsonDocument(db: object, doc: SQLWrapper): SQL {
	return postgres(db)
		? sql`CASE WHEN pg_input_is_valid(${doc}::text, 'jsonb') AND jsonb_typeof(${doc}) = 'object' THEN ${doc} ELSE '{}'::jsonb END`
		: sql`CASE WHEN json_valid(${doc}) THEN CASE WHEN json_type(${doc}) = 'object' THEN ${doc} ELSE '{}' END ELSE '{}' END`;
}
/** SQLite json_type 'integer' excludes reals; Postgres jsonb keeps the literal text. */
export function jinteger(
	db: object,
	doc: SQLWrapper,
	path: readonly string[],
): SQL {
	if (!postgres(db))
		return sql`json_type(${doc}, ${`$.${path.join(".")}`}) = 'integer'`;
	return sql`(jsonb_typeof(${doc} #> ${`{${path.join(",")}}`}::text[]) = 'number' AND (${doc} #>> ${`{${path.join(",")}}`}::text[]) ~ '^-?[0-9]+$')`;
}

/** instr() 1-based substring position on both stores. */
export function instrText(
	db: object,
	haystack: SQLWrapper,
	needle: string,
): SQL {
	return postgres(db)
		? sql`strpos(${haystack}, ${needle})`
		: sql`instr(${haystack}, ${needle})`;
}
/** trim() with an explicit code-point set on both stores. */
export function trimChars(db: object, value: SQLWrapper, chars: string): SQL {
	return postgres(db)
		? sql`btrim(${value}, ${chars})`
		: sql`trim(${value}, ${chars})`;
}
/** julianday() instant comparisons on both stores. */
export function instant(db: object, value: SQLWrapper): SQL {
	return postgres(db)
		? sql`CASE WHEN pg_input_is_valid(${value}, 'timestamp with time zone') THEN CASE WHEN ${value} ~ '(Z|[+-][0-9]{2}:[0-9]{2})$' THEN ${value}::timestamptz ELSE ${value}::timestamp AT TIME ZONE 'UTC' END END`
		: sql`julianday(${value})`;
}
export const EVIDENCE_TRIM_CHARS = String.fromCodePoint(
	9,
	10,
	11,
	12,
	13,
	32,
	160,
	5760,
	8192,
	8193,
	8194,
	8195,
	8196,
	8197,
	8198,
	8199,
	8200,
	8201,
	8202,
	8232,
	8233,
	8239,
	8287,
	12288,
	65279,
);

/** SQLite date parsing alone accepts non-ISO strings. Keep stored allocation
 * evidence closed to explicit timestamp syntax before comparing instants. */
export function allocationTimestamp(
	db: DbClient,
	column: "allocation_start" | "allocation_end",
) {
	const v = sql.identifier(column);
	if (postgres(db))
		return sql`(${v} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]+)?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$'
 AND pg_input_is_valid(${v}, 'timestamp with time zone'))`;
	return sql`(${v} GLOB '????-??-??T??:??:??*'
 AND (substr(${v},1,4) || substr(${v},6,2) || substr(${v},9,2) || substr(${v},12,2) || substr(${v},15,2) || substr(${v},18,2)) NOT GLOB '*[^0-9]*'
 AND date(substr(${v},1,10), '+0 days') = substr(${v},1,10)
 AND CAST(substr(${v},12,2) AS INTEGER) BETWEEN 0 AND 23
 AND CAST(substr(${v},15,2) AS INTEGER) BETWEEN 0 AND 59
 AND CAST(substr(${v},18,2) AS INTEGER) BETWEEN 0 AND 59
 AND (CASE WHEN substr(${v},-1) = 'Z' THEN
 (length(${v}) = 20 OR (length(${v}) > 21 AND substr(${v},20,1) = '.' AND substr(${v},21,length(${v})-21) NOT GLOB '*[^0-9]*'))
 ELSE (substr(${v},-6,1) IN ('+','-') AND substr(${v},-3,1) = ':'
 AND (substr(${v},-5,2) || substr(${v},-2,2)) NOT GLOB '*[^0-9]*'
 AND CAST(substr(${v},-5,2) AS INTEGER) BETWEEN 0 AND 23
 AND CAST(substr(${v},-2,2) AS INTEGER) BETWEEN 0 AND 59
 AND (length(${v}) = 25 OR (length(${v}) > 26 AND substr(${v},20,1) = '.' AND substr(${v},21,length(${v})-26) NOT GLOB '*[^0-9]*'))) END))`;
}
