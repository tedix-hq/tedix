/** One column as `pragma_table_info` reports it. */
export interface SchemaColumn {
	name: string;
	/** Declared type, upper-cased. SQLite stores the declared text verbatim. */
	type: string;
	notNull: boolean;
	/** Verbatim `dflt_value`, including quoting, or null when there is none. */
	defaultValue: string | null;
	/** 0 when not part of the primary key, otherwise its 1-based position. */
	primaryKey: number;
}

export interface SchemaTable {
	name: string;
	columns: SchemaColumn[];
}

export interface SchemaIndex {
	name: string;
	table: string;
	/** Normalized `CREATE INDEX` text. */
	definition: string;
}

export interface SchemaObject {
	name: string;
	type: "view" | "trigger";
	/** Normalized `CREATE VIEW`/`CREATE TRIGGER` text. */
	definition: string;
}

/**
 * Rows from {@link SCHEMA_OBJECT_SQL}. Typed loosely because they arrive as
 * JSON from Wrangler on one side and as `node:sqlite` rows on the other.
 */
export interface SchemaObjectRow {
	object_type: unknown;
	object_name: unknown;
	table_name: unknown;
	definition: unknown;
}

/** Rows from {@link SCHEMA_COLUMN_SQL}. */
export interface SchemaColumnRow {
	table_name: unknown;
	cid: unknown;
	column_name: unknown;
	column_type: unknown;
	not_null: unknown;
	default_value: unknown;
	pk: unknown;
}

/**
 * Objects the D1 authorizer refuses to introspect at all.
 *
 * `pragma_table_info` over an unfiltered `sqlite_master` fails the WHOLE query
 * with `not authorized: SQLITE_AUTH [code: 7500]` because the join reaches
 * D1/SQLite internal tables. This predicate is applied IDENTICALLY to both
 * queries and to both sides of the comparison, and it is a strict subset of
 * {@link isExcludedObjectName} — the TypeScript filter remains the authority, so
 * a filter that exists on only one side can never manufacture drift, which is
 * exactly how drizzle-kit's `tablesFilter` failed here before.
 */
const INTROSPECTABLE_NAME_PREDICATE =
	"name NOT LIKE 'sqlite\\_%' ESCAPE '\\' " +
	"AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' " +
	"AND name NOT LIKE 'd1\\_%' ESCAPE '\\'";

/** Every object SQLite will describe. */
export const SCHEMA_OBJECT_SQL =
	"SELECT type AS object_type, name AS object_name, tbl_name AS table_name, sql AS definition " +
	`FROM sqlite_master WHERE ${INTROSPECTABLE_NAME_PREDICATE} ORDER BY type, name`;

/**
 * Table-valued `pragma_table_info` in a single round trip. Verified working
 * against production D1 — a per-table PRAGMA loop would be ~250 remote calls.
 */
export const SCHEMA_COLUMN_SQL =
	'SELECT m.name AS table_name, p.cid AS cid, p.name AS column_name, p.type AS column_type, p."notnull" AS not_null, p.dflt_value AS default_value, p.pk AS pk ' +
	"FROM (SELECT name FROM sqlite_master WHERE type = 'table' AND " +
	`${INTROSPECTABLE_NAME_PREDICATE}) m ` +
	"JOIN pragma_table_info(m.name) p ORDER BY m.name, p.cid";

/**
 * Objects that exist in live D1 but are not owned by the migration chain, or
 * vice versa. Each entry is a deliberate, named exception — never a wildcard
 * that could hide a real product table.
 *
 * - `sqlite_*`  : SQLite internals, including UNIQUE auto-indexes.
 * - `_cf_*`/`d1_*`: Cloudflare/D1 internals.
 * - `tedix_drizzle_migrations`: Wrangler's native ledger, created by the
 *   ledger-cutover migration and owned by Wrangler, not by the schema.
 *
 * Kept aligned with `tablesFilter` in `drizzle.config.ts`.
 */
const EXCLUDED_OBJECT_NAMES = new Set([
	"tedix_drizzle_migrations",
	"__drizzle_migrations",
	"_cf_METADATA",
]);

const EXCLUDED_OBJECT_PREFIXES = ["sqlite_", "_cf_", "d1_"];

export function isExcludedObjectName(name: string): boolean {
	if (EXCLUDED_OBJECT_NAMES.has(name)) return true;
	const lowered = name.toLowerCase();
	return EXCLUDED_OBJECT_PREFIXES.some((prefix) => lowered.startsWith(prefix));
}

/**
 * Reduce DDL text to the form where only a real difference survives.
 *
 * SQLite stores the CREATE statement verbatim, so replaying the same migration
 * file locally yields byte-identical text; normalizing anyway keeps the check
 * from failing on a whitespace or quoting difference introduced by a hand-run
 * statement that is otherwise the same schema. Quoted-identifier styles are
 * stripped, keyword case is folded, and `IF NOT EXISTS` is dropped. Single
 * quotes are preserved so string literals still compare.
 */
export function normalizeDefinition(
	sql: string,
	/**
	 * The table an index belongs to. Supplying it strips that one table's
	 * qualifier from column references — see {@link stripOwnTableQualifier}.
	 * Never pass an owner for a view or trigger.
	 */
	ownerTable?: string,
): string {
	const normalized = sql
		.replace(/[`"[\]]/g, "")
		.replace(/\bIF\s+NOT\s+EXISTS\b/gi, "")
		.replace(/\s+/g, " ")
		.replace(/\s*([(),])\s*/g, "$1")
		.replace(/;\s*$/, "")
		.trim()
		.toLowerCase();
	return ownerTable
		? stripOwnTableQualifier(normalized, ownerTable.toLowerCase())
		: normalized;
}

/** Single-quoted string literals, kept intact by {@link stripOwnTableQualifier}. */
const SINGLE_QUOTED_LITERAL = /('(?:''|[^'])*')/;

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Remove the indexed table's own qualifier from an index definition.
 *
 * `CREATE INDEX ... ON organizations(x) WHERE "organizations"."x" IS NOT NULL`
 * and the same statement written `WHERE x IS NOT NULL` are the SAME index:
 * inside a `CREATE INDEX`, the indexed table is the only table in scope, so a
 * qualifier naming it is redundant and SQLite resolves both spellings to the
 * identical column. Production carries the bare spelling for
 * `organizations_descope_tenant_id_unique` because the index was created by
 * hand; the migration chain carries Drizzle's qualified spelling. Comparing raw
 * DDL text reported that as drift when nothing about the index differs.
 *
 * This is deliberately the NARROWEST rule that closes the false positive:
 *
 * - Only the index's OWN table name is stripped, so `other_table.x` still
 *   differs from `x` — and inside a view or trigger, where several tables are
 *   in scope and a qualifier is load-bearing, no stripping happens at all
 *   because callers pass no owner.
 * - Only the `<table>.` prefix disappears. Column names, key order, `UNIQUE`,
 *   collations, `ASC`/`DESC`, expressions and the structure of the partial
 *   predicate all still compare exactly, so real index drift still fails.
 * - String literals are left alone, so a predicate comparing against the
 *   literal `'organizations.x'` is not rewritten.
 */
function stripOwnTableQualifier(
	definition: string,
	ownerTable: string,
): string {
	const qualifier = new RegExp(
		`(^|[^a-z0-9_$])${escapeRegExp(ownerTable)}\\.`,
		"g",
	);
	return definition
		.split(SINGLE_QUOTED_LITERAL)
		.map((segment, index) =>
			index % 2 === 1 ? segment : segment.replace(qualifier, "$1"),
		)
		.join("");
}

function asString(value: unknown, context: string): string {
	if (typeof value !== "string") {
		throw new Error(`${context} is not a string: ${JSON.stringify(value)}`);
	}
	return value;
}

function asNumber(value: unknown, context: string): number {
	if (typeof value === "number") return value;
	if (typeof value === "bigint") return Number(value);
	throw new Error(`${context} is not a number: ${JSON.stringify(value)}`);
}

export function extractSchemaTables(
	columnRows: readonly SchemaColumnRow[],
): SchemaTable[] {
	const tables = new Map<string, SchemaColumn[]>();
	for (const row of columnRows) {
		const table = asString(row.table_name, "column row table_name");
		if (isExcludedObjectName(table)) continue;
		const columns = tables.get(table) ?? [];
		columns.push({
			name: asString(row.column_name, `${table} column name`),
			type: asString(row.column_type, `${table} column type`).toUpperCase(),
			notNull: asNumber(row.not_null, `${table} notnull`) !== 0,
			defaultValue:
				row.default_value === null || row.default_value === undefined
					? null
					: String(row.default_value),
			primaryKey: asNumber(row.pk, `${table} pk`),
		});
		tables.set(table, columns);
	}

	return [...tables.entries()].map(([name, columns]) => ({ name, columns }));
}

export function extractSchemaObjects(objectRows: readonly SchemaObjectRow[]): {
	indexes: SchemaIndex[];
	objects: SchemaObject[];
} {
	const indexes: SchemaIndex[] = [];
	const objects: SchemaObject[] = [];
	for (const row of objectRows) {
		const name = asString(row.object_name, "object row name");
		const type = asString(row.object_type, "object row type");
		if (isExcludedObjectName(name)) continue;
		const owner =
			typeof row.table_name === "string" ? row.table_name : undefined;
		if (owner && isExcludedObjectName(owner)) continue;
		// A NULL `sql` means SQLite generated the object itself (UNIQUE/PK
		// auto-indexes). Those are implied by the table definition and carry
		// no stable name to diff.
		if (typeof row.definition !== "string") continue;
		if (type === "index") {
			indexes.push({
				name,
				table: owner ?? "",
				definition: normalizeDefinition(row.definition, owner),
			});
		} else if (type === "view" || type === "trigger") {
			objects.push({
				name,
				type,
				definition: normalizeDefinition(row.definition),
			});
		}
	}
	return { indexes, objects };
}
