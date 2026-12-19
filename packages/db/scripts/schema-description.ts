/**
 * A machine-readable description of a SQLite schema, and the pure comparison
 * that turns two of them into a drift verdict.
 *
 * WHY THIS EXISTS INSTEAD OF `drizzle-kit push --explain`: drizzle-kit
 * 1.0.0-rc.4 ABORTS introspection when the database contains an index built
 * over an expression (`unexpected unique index '…' with expression value`), and
 * in `--output json` mode it exits 1 with empty stdout AND empty stderr. The
 * abort is global — not one table is compared — so the live-drift gate returns
 * NO VERDICT for the whole database, which is how production reached a
 * migration-bearing deploy with "Live D1 drift UNVERIFIED". That is a
 * deterministic capability gap in the tool, not a transport outage, so waiting
 * or re-running never fixes it.
 *
 * The replacement reads the schema the way SQLite itself describes it —
 * `sqlite_master` plus `pragma_table_info` — from BOTH sides:
 *
 *   expected = the reviewed migration chain replayed into a fresh in-memory DB
 *   actual   = live production D1, read over `wrangler d1 execute --remote`
 *
 * Both sides go through the same extraction and the same normalizer, so the
 * only thing a difference can mean is that production does not match the
 * migrations that were supposed to build it. Expression indexes are just rows
 * here; nothing in this path parses SQL semantics.
 *
 * This module is deliberately pure: no processes, no network, no filesystem.
 * It is the part that decides whether production ships, so it is the part that
 * must be unit-testable.
 */

import {
	extractSchemaObjects,
	extractSchemaTables,
	type SchemaColumnRow,
	type SchemaIndex,
	type SchemaObject,
	type SchemaObjectRow,
	type SchemaTable,
} from "./schema-introspection";

export interface SchemaDescription {
	tables: SchemaTable[];
	indexes: SchemaIndex[];
	objects: SchemaObject[];
}

/**
 * Build a comparable description from the two raw result sets.
 *
 * Tables come from the column query (a table with zero readable columns is not
 * describable and must not silently compare as empty), indexes and the
 * remaining objects from `sqlite_master`.
 */
export function buildSchemaDescription(
	objectRows: readonly SchemaObjectRow[],
	columnRows: readonly SchemaColumnRow[],
): SchemaDescription {
	const tables = extractSchemaTables(columnRows);
	const { indexes, objects } = extractSchemaObjects(objectRows);

	return {
		tables: tables.sort((a, b) => a.name.localeCompare(b.name)),
		indexes: indexes.sort((a, b) => a.name.localeCompare(b.name)),
		objects: objects.sort((a, b) => a.name.localeCompare(b.name)),
	};
}
