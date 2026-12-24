import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { pgTextArray } from "../../core-store/dialect";

function readJson(doc: SQLWrapper, path: readonly string[]): SQL {
	return sql`${doc} #> ${pgTextArray(path)}::text[]`;
}

export function jgetText(doc: SQLWrapper, path: readonly string[]): SQL {
	return sql`${doc} #>> ${pgTextArray(path)}::text[]`;
}

export function jgetNumber(doc: SQLWrapper, path: readonly string[]): SQL {
	return sql`CASE WHEN ${jtype(doc, path)} = 'number' THEN (${jgetText(doc, path)})::numeric END`.mapWith(
		Number,
	);
}

export function jtype(doc: SQLWrapper, path: readonly string[]): SQL {
	return sql`jsonb_typeof(${readJson(doc, path)})`;
}

export function jsonDocument(doc: SQLWrapper): SQL {
	return sql`CASE WHEN pg_input_is_valid(${doc}::text, 'jsonb') AND jsonb_typeof(${doc}) = 'object' THEN ${doc} ELSE '{}'::jsonb END`;
}

/** Preserve the distinction between an integer JSON value and a decimal. */
export function jinteger(doc: SQLWrapper, path: readonly string[]): SQL {
	return sql`(${jtype(doc, path)} = 'number' AND (${jgetText(doc, path)}) ~ '^-?[0-9]+$')`;
}

export function instrText(haystack: SQLWrapper, needle: string): SQL {
	return sql`strpos(${haystack}, ${needle})`;
}

export function trimChars(value: SQLWrapper, chars: string): SQL {
	return sql`btrim(${value}, ${chars})`;
}

export function instant(value: SQLWrapper): SQL {
	return sql`CASE WHEN pg_input_is_valid(${value}, 'timestamp with time zone') THEN CASE WHEN ${value} ~ '(Z|[+-][0-9]{2}:[0-9]{2})$' THEN ${value}::timestamptz ELSE ${value}::timestamp AT TIME ZONE 'UTC' END END`;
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

/** Require explicit ISO timestamp syntax before comparing allocation instants. */
export function allocationTimestamp(
	column: "allocation_start" | "allocation_end",
) {
	const v = sql.identifier(column);
	return sql`(${v} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]+)?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$'
 AND pg_input_is_valid(${v}, 'timestamp with time zone'))`;
}
