/** SQL fragments for queries that run only on the core Postgres store. */
import { BILLING_FIGURE_TOOLS } from "@tedix/api-contract/utils/billing-figure-tools";
import {
	searchRecovery,
	searchRecoveryPattern,
	searchWords,
} from "@tedix/api-contract/utils/search-words";
import { is, sql, type SQL, type SQLWrapper, type Table } from "drizzle-orm";
import { PgCustomColumn } from "drizzle-orm/pg-core";

export function pgTextArray(values: readonly string[]): string {
	return `{${values.map((value) => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`).join(",")}}`;
}

/** Tables using this selector must have an identity sequence. */
export function insertionSequence(table: Table): SQL<number> {
	return sql<number>`${table}.sequence`.mapWith(Number);
}

/** Paths are segments, never caller-supplied SQL or a JSONPath expression. */
export function jsonRead(
	column: SQLWrapper,
	path: readonly string[],
	kind: "text" | "number" | "boolean" | "json" = "text",
): SQL {
	if (!path.length) throw new Error("A JSON path needs at least one segment");
	// Inline the constant path: a bind parameter gives each use its own
	// placeholder, so Postgres treats the same read in SELECT and GROUP BY as
	// different expressions (error 42803).
	const pathLiteral = sql.raw(`'${pgTextArray(path).replaceAll("'", "''")}'`);
	const value = sql`${column} ${kind === "json" ? sql`#>` : sql`#>>`} ${pathLiteral}::text[]`;
	if (kind === "number" || kind === "boolean") {
		const typed = sql`CASE WHEN jsonb_typeof(${column} #> ${pathLiteral}::text[]) = ${kind} THEN ${kind === "number" ? sql`(${value})::numeric` : sql`(${value})::boolean`} END`;
		// Decode selected numbers without reducing numeric precision inside SQL.
		return kind === "number" ? typed.mapWith(Number) : typed;
	}
	// A column with a rule of its own applies it to a part of it as well.
	return is(column, PgCustomColumn) ? value.mapWith(column) : value;
}

/** SQL NULL means absent; JSON null retains its own type. */
export function jsonType(column: SQLWrapper, path: readonly string[]): SQL {
	return sql`jsonb_typeof(${jsonRead(column, path, "json")})`;
}

export function jsonWrite(
	column: SQLWrapper,
	path: readonly string[],
	value: unknown,
): SQL {
	if (!path.length) throw new Error("A JSON path needs at least one segment");
	const json = JSON.stringify(value);
	if (json === undefined) throw new Error("JSON values must be serializable");
	let document = sql`coalesce(${column}, '{}'::jsonb)`;
	for (let length = 1; length < path.length; length++) {
		const prefix = pgTextArray(path.slice(0, length));
		document = sql`jsonb_set(${document}, ${prefix}::text[], coalesce(${column} #> ${prefix}::text[], '{}'::jsonb), true)`;
	}
	return sql`jsonb_set(${document}, ${pgTextArray(path)}::text[], ${json}::text::jsonb, true)`;
}

/** One bound array, including empty sets. */
export function anyIds(column: SQLWrapper, ids: readonly string[]): SQL {
	return sql`${column} = ANY(${pgTextArray(ids)}::text[])`;
}

export function unixTime(value: SQLWrapper): SQL {
	return sql`floor(extract(epoch FROM ${value}::timestamptz))::bigint`;
}

export function dateTime(epoch: SQLWrapper): SQL {
	return sql`to_timestamp(${epoch})`;
}

/** INSERT…SELECT cannot cast a bound number or text to timestamptz implicitly. */
export function epochTimestamp(iso: string): SQL {
	return sql`to_timestamp(${Math.floor(Date.parse(iso) / 1000)})`;
}

export function containsText(column: SQLWrapper, text: string): SQL {
	return sql`strpos(${column}, ${text}) > 0`;
}

export function postgresSearchRecovery(column: SQLWrapper, typed: string) {
	const pattern = searchRecoveryPattern(searchRecovery(typed));
	return pattern ? sql`${column} ~* ${pattern}` : sql`false`;
}

/** Every typed word occurs in the text, in any order. The text is lowercase. */
export function containsWords(column: SQLWrapper, typed: string): SQL[] {
	return searchWords(typed).map((word) => {
		const pattern = `%${word.replace(/[\\%_]/g, "\\$&")}%`;
		return sql`${column} LIKE ${pattern} ESCAPE '\\'`;
	});
}

/** Sort key for a search: the typed name, then names holding every word. */
export function nameMatchRank(name: SQLWrapper, typed: string): SQL {
	const lower = sql`lower(${name})`;
	return sql`case
		when ${lower} = ${searchWords(typed).join(" ")} then 0
		when ${sql.join(containsWords(lower, typed), sql` AND `)} then 1
		else 2 end`;
}

/** Fold ASCII only, without locale-specific ILIKE. */
export function likeText(column: SQLWrapper, pattern: string): SQL {
	return sql`translate(${column}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') LIKE translate(${pattern}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') ESCAPE ''`;
}

export function booleanValue(value: boolean): SQL {
	return sql`${value}::boolean`;
}

/** Bind serialized JSON as text so postgres.js does not JSON-encode it again. */
export function jsonParameter(value: unknown): SQL {
	const text = JSON.stringify(value);
	if (text === undefined) throw new Error("JSON values must be serializable");
	return sql`${text}::text::jsonb`;
}

/**
 * Whether a saved record is still the one that was read. Reads leave quoted
 * billing answers out, so a record that names a billing read may differ; its
 * version or finished state decides then.
 */
export function savedAs(column: SQLWrapper, read: unknown): SQL {
	return sql`(${column}=${jsonParameter(read)} OR ${column}::text ~ ${BILLING_FIGURE_TOOLS.join("|")})`;
}
