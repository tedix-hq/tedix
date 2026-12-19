import { readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { APPLIED_BASELINE, isAppliedHistory } from "./migration-history";
import { splitMigrationStatements } from "./migration-statements";

/*
 * Cascade safety. D1 ignores `PRAGMA foreign_keys=OFF` in an applied migration,
 * so dropping (or renaming) a table that another table references ON DELETE
 * CASCADE deletes the child's rows. Reordering a rebuild does not help; the
 * cascade must be defused (drop the child's FK first, or repopulate the child
 * after the parent is final).
 *
 * The reference graph comes from replaying the migration chain statement by
 * statement into in-memory SQLite, not from the TypeScript schema: the blast
 * radius depends on the graph at that statement (including `__new_*` rebuild
 * tables), and a removed table's `.references(...)` disappears from TypeScript
 * in the same change that drops it.
 */

/** One FK edge that would fire when its parent table is dropped. */
interface CascadeReference {
	/** The table whose rows get deleted. */
	child: string;
	/** The child column carrying the ON DELETE CASCADE foreign key. */
	column: string;
	/** The table being dropped or renamed. */
	parent: string;
}

interface CascadeHazard {
	operation: "DROP TABLE" | "table rename";
	/** The dropped/renamed table. */
	table: string;
	references: CascadeReference[];
}

/**
 * Every ON DELETE CASCADE edge in the database, as SQLite reports it.
 *
 * `pragma_table_info`-style table-valued join, one round trip. The name filter
 * matches `schema-introspection.ts` so SQLite/D1 internals never appear.
 */
const CASCADE_CHILD_SQL =
	'SELECT m.name AS child, f."table" AS parent, f."from" AS column_name, f.on_delete AS on_delete ' +
	"FROM (SELECT name FROM sqlite_master WHERE type = 'table' " +
	"AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' " +
	"AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' " +
	"AND name NOT LIKE 'd1\\_%' ESCAPE '\\') m " +
	"JOIN pragma_foreign_key_list(m.name) f ORDER BY m.name, f.id, f.seq";

/**
 * Preserve quoted identifiers: Drizzle writes table names in backticks,
 * and stripping those would erase the names this parser is looking for.
 */
const sqlCommentsAndStringLiterals =
	/--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'/g;

const dropTableStatement =
	/\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?[`"[]?([A-Za-z0-9_]+)[`"\]]?/gi;
const renameTableStatement =
	/\bALTER\s+TABLE\s+[`"[]?([A-Za-z0-9_]+)[`"\]]?\s+RENAME\s+TO\b/gi;

/**
 * Statements that can never change what `pragma_foreign_key_list` reports —
 * data statements, index/trigger/view DDL, pragmas and transaction control.
 * The replay only needs the table graph, so these are not executed; anything
 * unrecognized still runs. This is most of a long chain's cost: index and
 * trigger creation plus backfill INSERTs are pure overhead here, and every
 * skipped schema object also makes the next `ALTER TABLE` cheaper, because
 * SQLite reparses the whole schema on each one.
 */
const graphNeutralStatement =
	/^\s*(?:insert|update|delete|replace|select|with|values|pragma|analyze|reindex|vacuum|begin|commit|end|rollback|savepoint|release|explain|create\s+(?:unique\s+)?index|drop\s+index|create\s+(?:temp(?:orary)?\s+)?trigger|drop\s+trigger|create\s+(?:temp(?:orary)?\s+)?view|drop\s+view)\b/i;

/** Whether `statement` can change the replayed reference graph. */
export function affectsReferenceGraph(statement: string): boolean {
	const executableSql = statement.replace(sqlCommentsAndStringLiterals, " ");
	return !graphNeutralStatement.test(executableSql);
}

/**
 * The tables a statement removes from under its children. A rename counts:
 * renaming a parent rewrites every child's FK to follow it, so in the rebuild
 * idiom the children end up pointing at the old table the next statement drops.
 */
function parseCascadeTargets(
	statement: string,
): { operation: CascadeHazard["operation"]; table: string }[] {
	const executableSql = statement.replace(sqlCommentsAndStringLiterals, " ");
	const targets: { operation: CascadeHazard["operation"]; table: string }[] =
		[];
	for (const match of executableSql.matchAll(dropTableStatement)) {
		targets.push({ operation: "DROP TABLE", table: match[1] as string });
	}
	for (const match of executableSql.matchAll(renameTableStatement)) {
		targets.push({ operation: "table rename", table: match[1] as string });
	}
	return targets;
}

/**
 * Children that lose rows when `parent` is dropped.
 *
 * A self-reference is excluded: the table is going away regardless, so its own
 * rows are not additional blast radius.
 */
export function findCascadeChildren(
	database: DatabaseSync,
	parent: string,
): CascadeReference[] {
	const rows = database.prepare(CASCADE_CHILD_SQL).all() as unknown as {
		child: string;
		parent: string;
		column_name: string;
		on_delete: string;
	}[];
	const target = parent.toLowerCase();
	return rows
		.filter(
			(row) =>
				String(row.on_delete).toUpperCase() === "CASCADE" &&
				String(row.parent).toLowerCase() === target &&
				String(row.child).toLowerCase() !== target,
		)
		.map((row) => ({
			child: String(row.child),
			column: String(row.column_name),
			parent: String(row.parent),
		}));
}

/**
 * Per-table acknowledgement directive. Separate from `destructive-reviewed` so
 * the author has to name each parent table whose cascade they accept.
 */
const cascadeReviewDirective =
	/^--\s*tedix:\s*cascade-reviewed\s+Work-Item:\s*[0-9a-f-]{36}\s+Table:\s*([A-Za-z0-9_]+)\s*$/gim;

function cascadeReviewedTables(sql: string): Set<string> {
	const tables = new Set<string>();
	for (const match of sql.matchAll(cascadeReviewDirective)) {
		tables.add((match[1] as string).toLowerCase());
	}
	return tables;
}

/**
 * Step one migration through `database`, reporting every cascade hazard, and
 * leave the database advanced past it so the next migration sees the real
 * graph.
 *
 * The check runs BEFORE each statement chunk executes, which is the moment the
 * cascade would fire. When a chunk holds several statements the graph is read
 * as of the chunk's start — conservative by construction, which is the correct
 * direction for a data-destruction gate.
 *
 * Statements that cannot change the graph (`affectsReferenceGraph`) are not
 * executed at all, so the replay stays proportional to real schema history
 * instead of to every index, trigger and backfill the chain ever ran.
 */
function inspectMigrationCascades(
	database: DatabaseSync,
	name: string,
	sql: string,
): CascadeHazard[] {
	const hazards: CascadeHazard[] = [];
	for (const statement of splitMigrationStatements(sql)) {
		if (!affectsReferenceGraph(statement)) continue;
		for (const { operation, table } of parseCascadeTargets(statement)) {
			const references = findCascadeChildren(database, table);
			if (references.length > 0) hazards.push({ operation, table, references });
		}
		try {
			database.exec(statement);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			throw new Error(
				`${name}: cascade replay could not execute a statement: ${reason}\nstatement: ${statement.slice(0, 400)}`,
			);
		}
	}
	return hazards;
}

function renderCascadeHazard(hazard: CascadeHazard): string {
	const paths = hazard.references
		.map(
			(reference) =>
				`    ${reference.child}.${reference.column} -> ${reference.parent} ON DELETE CASCADE (every row of ${reference.child} is deleted)`,
		)
		.join("\n");
	return `  ${hazard.operation} \`${hazard.table}\` cascades into:\n${paths}`;
}

/**
 * Replay the whole chain once, checking every drop and rename against the graph
 * that exists at that instant. Applied history is replayed for state but not
 * judged.
 */
export function checkCascadeSafety(
	directory: string,
	files: readonly string[],
	appliedBaseline: string | null = APPLIED_BASELINE,
): void {
	const database = new DatabaseSync(":memory:");
	try {
		// Matches the replay in `expected-schema.ts`: migrations reference tables
		// created later and backfill against an empty database. The graph is
		// read, never enforced.
		database.exec("PRAGMA foreign_keys = OFF");
		for (const name of files) {
			const sql = readFileSync(path.join(directory, name), "utf8");
			const hazards = inspectMigrationCascades(database, name, sql);
			if (hazards.length === 0 || isAppliedHistory(name, appliedBaseline))
				continue;
			const reviewed = cascadeReviewedTables(sql);
			const unreviewed = hazards.filter(
				(hazard) => !reviewed.has(hazard.table.toLowerCase()),
			);
			if (unreviewed.length === 0) continue;
			throw new Error(
				`${name}: drops or renames a table that another table references ON DELETE CASCADE.\n` +
					`${unreviewed.map(renderCascadeHazard).join("\n")}\n` +
					"D1 does NOT honour `PRAGMA foreign_keys=OFF` in an applied migration, so those " +
					"rows WILL be deleted. Reordering does not help; the cascade must be defused (drop the " +
					"child's foreign key first, or repopulate the child after the parent is final).\n" +
					"If the deletion is intended, add one directive per table:\n" +
					unreviewed
						.map(
							(hazard) =>
								`  -- tedix: cascade-reviewed Work-Item: <uuid> Table: ${hazard.table}`,
						)
						.join("\n"),
			);
		}
	} finally {
		database.close();
	}
}
