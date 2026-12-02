/**
 * Generate SQLite DDL directly from the Drizzle schema, for tests.
 *
 * Test doubles in this package used to hand-write `CREATE TABLE` blocks. That
 * is a silent drift surface in both directions: a test can pass against a
 * column set the real table does not have, and a migration can add a NOT NULL
 * column that no test ever exercises. Deriving DDL from the same table objects
 * production uses means a schema change is reflected in every test that touches
 * the table, for free.
 *
 * This intentionally covers the subset of SQLite DDL the schema actually uses —
 * column types, NOT NULL, PRIMARY KEY (single and composite), DEFAULT, UNIQUE,
 * CHECK, foreign keys, and indexes with their partial-index WHERE clauses. It
 * is not a general-purpose DDL emitter; `drizzle-kit generate` remains the
 * source of truth for real migrations.
 */

import { is, SQL } from "drizzle-orm";
import {
	getTableConfig,
	type SQLiteColumn,
	SQLiteDialect,
	SQLiteTable,
	type SQLiteTable as SQLiteTableT,
} from "drizzle-orm/sqlite-core";
import { capabilityLinks, orgCapabilities } from "../schema/capabilities";
import { organizations } from "../schema/organizations";
import {
	osApprovalPolicyRevisions,
	osApprovalRules,
	runtimeApprovalPolicyDecisions,
} from "../schema/os-approval-rules";
import { projects } from "../schema/projects";
import { tediObjectives } from "../schema/tedi-objectives";
import {
	MEMORY_EDGE_ORG_COUNT_TRIGGERS,
	MEMORY_FACT_ORG_COUNT_TRIGGERS,
	memoryEdgeOrgCounts,
	memoryEdges,
	memoryFactOrgCounts,
	memoryFacts,
} from "../schema/memory-graph";
import {
	WORK_ITEM_ORG_COUNT_TRIGGERS,
	WORK_ITEM_TITLE_SEARCH_DDL,
	workAttemptOutcomes,
	workAttempts,
	workItemComments,
	workItemOrgCounts,
	workItemRelations,
	workItems,
} from "../schema/work-items";
import {
	workApprovalProposals,
	workApprovalDecisions,
	workBudgetEnvelopes,
	workCaseItems,
	workCases,
	workResourcePools,
	workResourceRequirements,
	workInteractionResponses,
	workInteractionDecisionHistory,
	WORK_INTERACTION_DECISION_HISTORY_TRIGGERS,
} from "../schema/work-factory";

let indexDialect: SQLiteDialect | undefined;

/** Renders an index expression the way `CREATE INDEX` accepts it. */
function indexExpression(expression: SQL): string {
	indexDialect ??= new SQLiteDialect();
	return indexDialect.sqlToQuery(expression.inlineParams(), "indexes").sql;
}

function quote(identifier: string): string {
	return `"${identifier.replace(/"/g, '""')}"`;
}

function literal(value: unknown): string {
	if (value === null) return "NULL";
	if (typeof value === "number") return String(value);
	if (typeof value === "boolean") return value ? "1" : "0";
	if (typeof value === "string") return `'${value.replace(/'/g, "''")}'`;
	return `'${JSON.stringify(value).replace(/'/g, "''")}'`;
}

function columnDdl(column: SQLiteColumn, isLonePrimaryKey: boolean): string {
	const parts = [quote(column.name), column.getSQLType()];
	if (isLonePrimaryKey) parts.push("PRIMARY KEY");
	if (column.notNull && !isLonePrimaryKey) parts.push("NOT NULL");
	// `$defaultFn` / `$default` are applied by the driver at insert time and emit
	// no DDL default, so only a materialised default is rendered here.
	if (column.default !== undefined && !is(column.default, SQL)) {
		parts.push(`DEFAULT ${literal(column.default)}`);
	}
	if (column.generated) {
		const expression =
			typeof column.generated.as === "function"
				? column.generated.as()
				: column.generated.as;
		parts.push(
			`GENERATED ALWAYS AS (${is(expression, SQL) ? indexExpression(expression) : expression}) ${column.generated.mode ?? "virtual"}`,
		);
	}
	return parts.join(" ");
}

export interface TableDdlOptions {
	/**
	 * Emit `FOREIGN KEY` clauses (default true). The logs database holds copies
	 * of ledger tables without their parent tables, so its DDL omits them.
	 */
	foreignKeys?: boolean;
	/**
	 * Emit indexes built over expressions (default false). Test doubles skip
	 * them: several fixtures apply the real migration next to this DDL, and the
	 * retention tests store deliberately non-JSON metadata that a json_extract
	 * index would reject. The logs-database renderer turns them on so its
	 * checked-in migrations are compared index for index.
	 */
	expressionIndexes?: boolean;
}

/** Render `CREATE TABLE` (plus its indexes) for one Drizzle table. */
export function tableDdl(
	table: SQLiteTable,
	options: TableDdlOptions = {},
): string[] {
	const config = getTableConfig(table);
	const primaryKeyColumns = config.columns.filter((column) => column.primary);
	const compositePrimaryKey = config.primaryKeys[0];

	const definitions: string[] = config.columns.map((column) =>
		columnDdl(
			column,
			primaryKeyColumns.length === 1 && column.primary && !compositePrimaryKey,
		),
	);

	if (compositePrimaryKey) {
		definitions.push(
			`PRIMARY KEY (${compositePrimaryKey.columns.map((column) => quote(column.name)).join(", ")})`,
		);
	}

	for (const unique of config.uniqueConstraints) {
		definitions.push(
			`UNIQUE (${unique.columns.map((column) => quote(column.name)).join(", ")})`,
		);
	}

	for (const foreignKey of options.foreignKeys === false
		? []
		: config.foreignKeys) {
		const reference = foreignKey.reference();
		definitions.push(
			`FOREIGN KEY (${reference.columns.map((column) => quote(column.name)).join(", ")}) ` +
				`REFERENCES ${quote(getTableConfig(reference.foreignTable).name)} ` +
				`(${reference.foreignColumns.map((column) => quote(column.name)).join(", ")})` +
				(foreignKey.onDelete ? ` ON DELETE ${foreignKey.onDelete}` : ""),
		);
	}

	const statements = [
		`CREATE TABLE ${quote(config.name)} (\n\t${definitions.join(",\n\t")}\n);`,
	];

	for (const index of config.indexes) {
		const indexConfig = index.config;
		const hasExpression = indexConfig.columns.some((column) => is(column, SQL));
		if (hasExpression && !options.expressionIndexes) continue;
		// An expression renders the way drizzle-kit writes it: column references
		// unqualified ("." is not allowed in index expressions), parameters
		// inlined.
		const members = indexConfig.columns.map((column) =>
			is(column, SQL) ? indexExpression(column) : quote(column.name),
		);
		statements.push(
			`CREATE ${indexConfig.unique ? "UNIQUE " : ""}INDEX ${quote(indexConfig.name)} ` +
				`ON ${quote(config.name)} (${members.join(", ")})` +
				(indexConfig.where
					? ` WHERE ${indexExpression(indexConfig.where)}`
					: "") +
				";",
		);
	}

	return statements;
}

/**
 * Render DDL for every table given, in the order supplied.
 *
 * Order matters when foreign keys are enforced: list parents before children,
 * or create the tables with `PRAGMA foreign_keys = OFF`.
 */
export function schemaDdl(...tables: SQLiteTable[]): string;
export function schemaDdl(
	options: TableDdlOptions,
	...tables: SQLiteTable[]
): string;
export function schemaDdl(
	optionsOrTable: TableDdlOptions | SQLiteTable,
	...tables: SQLiteTable[]
): string {
	const isOptions = !is(optionsOrTable, SQLiteTable);
	const options = isOptions ? (optionsOrTable as TableDdlOptions) : {};
	const list = isOptions ? tables : [optionsOrTable as SQLiteTableT, ...tables];
	return list
		.flatMap((table) => [
			...tableDdl(table, options),
			...maintainedTotalDdl(table, list),
			...(table === workItems ? WORK_ITEM_TITLE_SEARCH_DDL : []),
			...(table === workInteractionResponses
				? [
						...(list.includes(workInteractionDecisionHistory)
							? []
							: tableDdl(workInteractionDecisionHistory, options)),
						...WORK_INTERACTION_DECISION_HISTORY_TRIGGERS,
					]
				: []),
		])
		.join("\n");
}

/**
 * Tables whose per-organization total is kept by database triggers, which
 * Drizzle does not model. A test double of such a table gets the total's table
 * and triggers with it, so reads of the total see what production sees.
 */
const MAINTAINED_TOTALS = new Map<
	SQLiteTable,
	{ totals: SQLiteTable; triggers: readonly string[] }
>([
	[
		workItems,
		{ totals: workItemOrgCounts, triggers: WORK_ITEM_ORG_COUNT_TRIGGERS },
	],
	[
		memoryFacts,
		{ totals: memoryFactOrgCounts, triggers: MEMORY_FACT_ORG_COUNT_TRIGGERS },
	],
	// Its fact triggers need memory_facts created first, as the foreign keys do.
	[
		memoryEdges,
		{ totals: memoryEdgeOrgCounts, triggers: MEMORY_EDGE_ORG_COUNT_TRIGGERS },
	],
]);

/**
 * The totals table and triggers of a table a test double wrote by hand, to
 * run after its own `CREATE TABLE`.
 */
export function maintainedTotalsDdl(table: SQLiteTable): string {
	return maintainedTotalDdl(table, []).join("\n");
}

function maintainedTotalDdl(table: SQLiteTable, list: SQLiteTable[]): string[] {
	const maintained = MAINTAINED_TOTALS.get(table);
	if (!maintained) return [];
	return [
		// Without its foreign key: many doubles have no organizations table.
		...(list.includes(maintained.totals)
			? []
			: tableDdl(maintained.totals, { foreignKeys: false })),
		...maintained.triggers,
	];
}

export const approvalPolicyFixtureTables = [
	osApprovalPolicyRevisions,
	osApprovalRules,
	runtimeApprovalPolicyDecisions,
] as const;

/** Current artifact-neutral Work factory schema for focused in-memory tests. */
export function canonicalWorkFactoryDdl(): string {
	return schemaDdl(
		organizations,
		projects,
		workItems,
		workItemRelations,
		workAttempts,
		workAttemptOutcomes,
		workResourcePools,
		workResourceRequirements,
		workApprovalProposals,
		workApprovalDecisions,
		...approvalPolicyFixtureTables,
		workBudgetEnvelopes,
		workCases,
		workCaseItems,
		workItemComments,
		tediObjectives,
		orgCapabilities,
		capabilityLinks,
	);
}
