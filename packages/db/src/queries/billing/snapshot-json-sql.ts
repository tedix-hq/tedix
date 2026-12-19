import { getColumns, getTableName, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";

/** Cast target for a JSON-extracted value, matching the physical column type. */
export function pgCast(sqlType: string | null | undefined): string | null {
	switch (sqlType) {
		case "bigint":
		case "integer":
		case "smallint":
			return "bigint";
		case "double precision":
		case "real":
			return "double precision";
		case "numeric":
			return "numeric";
		case "boolean":
			return "boolean";
		case "json":
		case "jsonb":
			return "jsonb";
		case "timestamp with time zone":
			return "timestamptz";
		case "timestamp without time zone":
			return "timestamp";
		default:
			return null;
	}
}

/** Postgres `::type` cast as a literal fragment. */
export function castTo(
	read: ReturnType<typeof sql>,
	type: string,
): ReturnType<typeof sql> {
	switch (type) {
		case "bigint":
			return sql`(${read})::bigint`;
		case "double precision":
			return sql`(${read})::double precision`;
		case "numeric":
			return sql`(${read})::numeric`;
		case "boolean":
			return sql`(${read})::boolean`;
		case "jsonb":
			return sql`(${read})::jsonb`;
		case "timestamptz":
			return sql`(${read})::timestamptz`;
		case "timestamp":
			return sql`(${read})::timestamp`;
		default:
			return sql`(${read})`;
	}
}

export type CoreTable = Parameters<typeof getTableName>[0];

/** `getSQLType()` of the Postgres column behind a SQLite schema table. */
export function pgColumnType(
	db: object,
	table: CoreTable,
	key: string,
): string | null {
	const columns = getColumns(coreTable(db, table)) as Record<
		string,
		{ getSQLType?: () => string }
	>;
	return columns[key]?.getSQLType?.() ?? null;
}

/** `value` extracted from a JSON document, typed for Postgres when `table` is given. */
export function snapshotValue(
	db: object,
	document: ReturnType<typeof sql>,
	table: CoreTable | undefined,
	key: string,
	asJson = false,
) {
	if (coreStore(db) === "postgres") {
		const read = asJson
			? sql`${document} -> ${key}`
			: sql`${document} ->> ${key}`;
		const cast =
			asJson || table === undefined
				? null
				: pgCast(pgColumnType(db, table, key));
		return cast ? castTo(read, cast) : read;
	}
	return sql`json_extract(${document}, ${sql.raw(`'$.${key}'`)})`;
}
