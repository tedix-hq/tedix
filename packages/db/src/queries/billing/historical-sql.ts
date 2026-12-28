import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { pgTextArray } from "../../core-store/pg-sql";
import { billingHistoricalDecisions } from "../../schema-pg/tables/billing";

/** Normalize explicit offsets and interpret unzoned stored timestamps as UTC. */
export function instant(value: string | number | SQLWrapper): SQL {
	const v = typeof value === "object" ? value : sql`${value}`;
	return sql`CASE WHEN pg_input_is_valid(${v}, 'timestamp with time zone') THEN CASE WHEN ${v} ~ '(Z|[+-][0-9]{2}:[0-9]{2})$' THEN ${v}::timestamptz ELSE ${v}::timestamp AT TIME ZONE 'UTC' END END`;
}

export const nowInstant = sql`now()`;

export function nowPlusSeconds(seconds: number): SQL {
	return sql`now() + ${seconds}::float8 * interval '1 second'`;
}

export function isSame(left: SQLWrapper, right: SQLWrapper): SQL {
	return sql`${left} IS NOT DISTINCT FROM ${right}`;
}

export function isDifferent(left: SQLWrapper, right: SQLWrapper): SQL {
	return sql`${left} IS DISTINCT FROM ${right}`;
}

export function jget(
	doc: SQLWrapper,
	path: readonly string[],
	kind: "text" | "number" | "json" = "text",
): SQL {
	const pathParam = sql`${pgTextArray(path)}::text[]`;
	const json = sql`${doc} #> ${pathParam}`;
	if (kind === "json") return json;
	const text = sql`${doc} #>> ${pathParam}`;
	if (kind === "text") return text;
	return sql`CASE WHEN jsonb_typeof(${json}) = 'number' THEN (${text})::numeric END`;
}

export function jtype(doc: SQLWrapper, path: readonly string[]): SQL {
	return sql`jsonb_typeof(${jget(doc, path, "json")})`;
}

export function jinteger(doc: SQLWrapper, path: readonly string[]): SQL {
	return sql`(${jtype(doc, path)} = 'number' AND (${jget(doc, path)}) ~ '^-?[0-9]+$')`;
}

export function jvalid(doc: SQLWrapper): SQL {
	return sql`pg_input_is_valid(${doc}::text, 'jsonb')`;
}

/** Let Drizzle's JSONB encoder serialize one plain value for the SQL parameter. */
export function historicalJson(value: unknown): SQL {
	return sql`${sql.param(value, billingHistoricalDecisions.payload)}::jsonb`;
}

export function jeq(
	doc: SQLWrapper,
	path: readonly string[] | null,
	right: unknown,
): SQL {
	return sql`${path ? jget(doc, path, "json") : doc} = ${historicalJson(right)}`;
}
