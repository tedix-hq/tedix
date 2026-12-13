import { createHash } from "node:crypto";
import type { PgQuery } from "../../../scripts/db/core-copy.ts";
import { RolloutError } from "./schema-rollout.ts";

export interface ReviewedIndexKeyExpectation {
	pos: number;
	column: string | null;
	opclass: string;
	opclassSchema: string;
	extension: string | null;
	extensionVersion: string | null;
}

export interface ReviewedIndexExpectation {
	kind: "index";
	schema: string;
	tableSchema: string;
	table: string;
	name: string;
	method: string;
	unique: boolean;
	concurrently: boolean;
	expectedIndexDef: string;
	expectedExprs: string | null;
	expectedPred: string | null;
	expectedKeys: readonly ReviewedIndexKeyExpectation[];
}

export interface ReviewedExtensionExpectation {
	kind: "extension";
	name: string;
	schema: string;
	version: string;
}

export interface ReviewedTableColumnExpectation {
	name: string;
	/** format_type(atttypid, atttypmod) */
	dataType: string;
	udtSchema: string;
	udtName: string;
	nullable: boolean;
	/** pg_get_expr(adbin, adrelid), as information_schema.columns.column_default prints it */
	columnDefault: string | null;
	/** pg_attribute.attidentity ("" when not an identity column) */
	identity: string;
	/** pg_attribute.attgenerated ("" when not generated) */
	generated: string;
}

export interface ReviewedTableExpectation {
	kind: "table";
	schema: string;
	name: string;
	columns: readonly ReviewedTableColumnExpectation[];
	primaryKey: { name: string; columns: readonly string[] };
}

export interface ReviewedForeignKeyExpectation {
	kind: "foreignKey";
	schema: string;
	table: string;
	name: string;
	/** Exact pg_get_constraintdef(oid) output; the constraint must also be convalidated. */
	expectedDef: string;
}

/** A plain text/bigint column with an optional constant default. */
export interface ReviewedPlainColumn {
	/** format_type(atttypid, atttypmod) */
	dataType: "text" | "bigint";
	nullable: boolean;
	/** pg_get_expr(adbin, adrelid), or null for no default */
	columnDefault: string | null;
}

type ReviewedAlterTarget = {
	schema: string;
	name: string;
} & (
	| {
			kind: "addColumn";
			table: string;
			functionName?: never;
			/**
			 * Exact plain-column expectation. Absent means the original nullable
			 * tsvector recall column, which carries no default.
			 */
			column?: ReviewedPlainColumn;
	  }
	| { kind: "function"; table?: never; functionName?: never }
	| { kind: "trigger"; table: string; functionName: string }
);

type ReviewedAlterExpectation =
	| Exclude<ReviewedAlterTarget, { kind: "function" }>
	| (Extract<ReviewedAlterTarget, { kind: "function" }> & {
			/** Exact pg_get_functiondef(oid) output. */
			expectedDef: string;
	  });

export type ReviewedStatementExpectation =
	| ReviewedIndexExpectation
	| ReviewedExtensionExpectation
	| ReviewedTableExpectation
	| ReviewedForeignKeyExpectation
	| ReviewedAlterExpectation;

export interface ReviewedAdditiveMigration {
	name: string;
	sha256: string;
	statements: readonly ReviewedStatementExpectation[];
}

export interface StatementReceipt {
	kind: ReviewedStatementExpectation["kind"];
	name: string;
	outcome: "created" | "preserved" | "verified";
	retries: number;
	schema?: string;
	version?: string;
	table?: string;
	columns?: number;
	def?: string;
	exprs?: string | null;
	pred?: string | null;
	ready?: boolean;
	valid?: boolean;
	live?: boolean;
}

export function migrationSha256(sql: string): string {
	return createHash("sha256").update(sql).digest("hex");
}

export interface ParsedIndexHead {
	unique: boolean;
	concurrently: boolean;
	name: string;
	schema: string;
	table: string;
	method: string;
}

export type ClassifiedStatement =
	| { kind: "index"; index: ParsedIndexHead }
	| { kind: "extension"; name: string }
	| { kind: "table"; schema: string; name: string }
	| { kind: "foreignKey"; schema: string; table: string; name: string }
	| ReviewedAlterTarget
	| { kind: "other" };

const IDENT = `[a-z_][a-z0-9_]*`;

export function splitStatements(sql: string): string[] {
	return sql
		.split(/-->\s*statement-breakpoint/)
		.map((part) =>
			part
				.split("\n")
				.filter((line) => !line.trimStart().startsWith("--"))
				.join("\n")
				.trim(),
		)
		.filter((part) => part.length > 0);
}

function parseCreateIndexHead(statement: string): ParsedIndexHead {
	const trimmed = statement.trim();
	const head = new RegExp(
		`^create\\s+(unique\\s+)?index\\s+(concurrently\\s+)?` +
			`(if\\s+not\\s+exists\\s+)?` +
			`(?:"(${IDENT})"|(${IDENT}))\\s+on\\s+` +
			`(?:"(${IDENT})"|(${IDENT}))?(?:\\s*\\.\\s*)?(?:"(${IDENT})"|(${IDENT}))` +
			`(?:\\s+using\\s+(${IDENT}))?`,
		"i",
	).exec(trimmed);
	if (!head)
		throw new RolloutError(`Cannot parse CREATE INDEX: ${statement}`, 400);
	const name = head[4] ?? head[5];
	const first = head[6] ?? head[7];
	const second = head[8] ?? head[9];
	const schema = first ?? "public";
	const table = second;
	if (!name || !table)
		throw new RolloutError(`Cannot parse CREATE INDEX: ${statement}`, 400);
	// Guard against multi-statement smuggling after a semicolon.
	const withoutTrailingSemi = trimmed.replace(/;+\s*$/, "");
	if (withoutTrailingSemi.includes(";"))
		throw new RolloutError(
			`CREATE INDEX chunk contains multiple statements: ${statement}`,
			400,
		);
	return {
		unique: Boolean(head[1]),
		concurrently: Boolean(head[2]),
		name,
		schema,
		table,
		method: (head[10] ?? "btree").toLowerCase(),
	};
}

const QUALIFIED_NAME = `(?:(?:"(${IDENT})"|(${IDENT}))\\s*\\.\\s*)?(?:"(${IDENT})"|(${IDENT}))`;

/**
 * Index just past the parenthesis that closes the one at `open`, skipping
 * single-quoted literals and double-quoted identifiers; -1 when unbalanced.
 */
function matchingParenEnd(text: string, open: number): number {
	let depth = 0;
	for (let i = open; i < text.length; i += 1) {
		const ch = text[i];
		if (ch === "'" || ch === '"') {
			const close = text.indexOf(ch, i + 1);
			if (close === -1) return -1;
			i = close;
			continue;
		}
		if (ch === "(") depth += 1;
		else if (ch === ")") {
			depth -= 1;
			if (depth === 0) return i + 1;
		}
	}
	return -1;
}

/**
 * Plain `CREATE TABLE [schema.]name (...)` whose column list is the whole
 * statement: no IF NOT EXISTS, TEMP/UNLOGGED, AS SELECT, PARTITION OF,
 * INHERITS, WITH or TABLESPACE clauses, and no second statement.
 */
function classifyCreateTable(trimmed: string): ClassifiedStatement {
	const head = new RegExp(
		`^create\\s+table\\s+${QUALIFIED_NAME}\\s*\\(`,
		"i",
	).exec(trimmed);
	if (!head) return { kind: "other" };
	const name = head[3] ?? head[4];
	if (!name) return { kind: "other" };
	const end = matchingParenEnd(trimmed, head[0].length - 1);
	if (end === -1 || !/^\s*;?\s*$/.test(trimmed.slice(end)))
		return { kind: "other" };
	if (trimmed.slice(0, end).includes(";")) return { kind: "other" };
	return { kind: "table", schema: head[1] ?? head[2] ?? "public", name };
}

/**
 * `ALTER TABLE [ONLY] [schema.]table ADD CONSTRAINT name FOREIGN KEY (...)
 * REFERENCES ...` as one statement, never NOT VALID. Every other ALTER form
 * classifies as "other".
 */
function classifyAddForeignKey(trimmed: string): ClassifiedStatement {
	const head = new RegExp(
		`^alter\\s+table\\s+(?:only\\s+)?${QUALIFIED_NAME}\\s+add\\s+constraint\\s+` +
			`(?:"(${IDENT})"|(${IDENT}))\\s+foreign\\s+key\\s*\\([^;]*\\)\\s*references\\s`,
		"i",
	).exec(trimmed);
	if (!head) return { kind: "other" };
	const table = head[3] ?? head[4];
	const name = head[5] ?? head[6];
	if (!table || !name) return { kind: "other" };
	const withoutTrailingSemi = trimmed.replace(/;+\s*$/, "");
	if (withoutTrailingSemi.includes(";")) return { kind: "other" };
	if (/\snot\s+valid\b/i.test(withoutTrailingSemi)) return { kind: "other" };
	return {
		kind: "foreignKey",
		schema: head[1] ?? head[2] ?? "public",
		table,
		name,
	};
}

export function classifyStatement(statement: string): ClassifiedStatement {
	const trimmed = statement.trim();
	// Admit only these narrow, schema-qualified forms. The digest also pins the
	// complete function body, whose dollar quotes can contain semicolons.
	const column =
		/^alter\s+table\s+"([a-z_][a-z0-9_]*)"\."([a-z_][a-z0-9_]*)"\s+add\s+column\s+"([a-z_][a-z0-9_]*)"\s+tsvector\s*;?$/i.exec(
			trimmed,
		);
	if (column)
		return {
			kind: "addColumn",
			schema: column[1]!,
			table: column[2]!,
			name: column[3]!,
		};
	const plain =
		/^alter\s+table\s+"([a-z_][a-z0-9_]*)"\s+add\s+column\s+"([a-z_][a-z0-9_]*)"\s+(text|bigint)(?:\s+default\s+('[a-z0-9_]*'|-?\d+))?(\s+not\s+null)?\s*;?$/i.exec(
			trimmed,
		);
	if (plain) {
		const dataType = plain[3]!.toLowerCase() as ReviewedPlainColumn["dataType"];
		const literal = plain[4];
		if (
			literal !== undefined &&
			literal.startsWith("'") !== (dataType === "text")
		)
			return { kind: "other" };
		return {
			kind: "addColumn",
			schema: "public",
			table: plain[1]!,
			name: plain[2]!,
			column: {
				dataType,
				nullable: plain[5] === undefined,
				columnDefault:
					literal === undefined
						? null
						: dataType === "text"
							? `${literal}::text`
							: literal,
			},
		};
	}
	const fn =
		/^create\s+function\s+"([a-z_][a-z0-9_]*)"\."([a-z_][a-z0-9_]*)"\(\)\s+returns\s+trigger\s+language\s+plpgsql\s+set\s+search_path\s*=\s*pg_catalog\s+as\s+\$function\$(?:(?!\$function\$)[\s\S])*\$function\$\s*;?$/i.exec(
			trimmed,
		);
	if (fn) return { kind: "function", schema: fn[1]!, name: fn[2]! };
	const trigger =
		/^create\s+trigger\s+"([a-z_][a-z0-9_]*)"\s+before\s+insert\s+or\s+update\s+on\s+"([a-z_][a-z0-9_]*)"\."([a-z_][a-z0-9_]*)"\s+for\s+each\s+row\s+execute\s+function\s+"\2"\."([a-z_][a-z0-9_]*)"\(\)\s*;?$/i.exec(
			trimmed,
		);
	if (trigger)
		return {
			kind: "trigger",
			name: trigger[1]!,
			schema: trigger[2]!,
			table: trigger[3]!,
			functionName: trigger[4]!,
		};
	if (/^create\s+(unique\s+)?index\s/i.test(trimmed))
		return { kind: "index", index: parseCreateIndexHead(trimmed) };
	if (/^create\s+table\s/i.test(trimmed)) return classifyCreateTable(trimmed);
	if (/^alter\s+table\s/i.test(trimmed)) return classifyAddForeignKey(trimmed);
	const extension =
		/^create\s+extension\s+(if\s+not\s+exists\s+)?(?:"([a-z_][a-z0-9_]*)"|([a-z_][a-z0-9_]*))\s*;?\s*$/i.exec(
			trimmed,
		);
	if (extension) {
		const name = extension[2] ?? extension[3];
		if (name) return { kind: "extension", name };
	}
	return { kind: "other" };
}

export function isReviewedAlter(
	value: ClassifiedStatement | ReviewedStatementExpectation,
): value is ReviewedAlterTarget {
	return (
		value.kind === "addColumn" ||
		value.kind === "function" ||
		value.kind === "trigger"
	);
}

async function reviewedAlterState(
	query: PgQuery,
	expected: ReviewedAlterExpectation,
): Promise<{ matches: boolean; def: string } | undefined> {
	const { kind, schema, table, name, functionName } = expected;
	if (kind === "function") {
		const { rows } = await query(
			`SELECT CASE WHEN p.prokind = 'f' THEN pg_get_functiondef(p.oid) END AS def
			FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
			WHERE n.nspname = $1 AND p.proname = $2 AND p.pronargs = 0`,
			[schema, name],
		);
		const row = rows[0];
		return (
			row && { matches: row.def === expected.expectedDef, def: String(row.def) }
		);
	}
	if (kind === "addColumn") {
		const { rows } = await query(
			`SELECT format_type(a.atttypid, a.atttypmod) AS def,
				a.attname IS NOT NULL AS present,
				c.relkind = 'r' AND c.relpersistence = 'p' AND NOT EXISTS (
					SELECT 1 FROM pg_inherits i WHERE i.inhparent = c.oid OR i.inhrelid = c.oid
				) AS target_ok,
				a.atttypid = 'pg_catalog.tsvector'::regtype AND a.atttypmod = -1
				AND NOT a.attnotnull AND NOT a.atthasdef AND NOT a.atthasmissing
				AND a.attidentity = '' AND a.attgenerated = '' AS matches,
				NOT a.attnotnull AS nullable,
				pg_get_expr(d.adbin, d.adrelid) AS column_default,
				a.attidentity = '' AND a.attgenerated = '' AS plain
			FROM pg_class c
			JOIN pg_namespace n ON n.oid = c.relnamespace
			LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = $3
				AND a.attnum > 0 AND NOT a.attisdropped
			LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
			WHERE n.nspname = $1 AND c.relname = $2`,
			[schema, table, name],
		);
		const row = rows[0];
		if (row?.target_ok !== true)
			throw new RolloutError(
				`Reviewed column target ${schema}.${table} must be an existing permanent table without inheritance`,
				409,
			);
		if (row.present !== true) return undefined;
		const column = expected.column;
		const matches = column
			? row.plain === true &&
				row.def === column.dataType &&
				row.nullable === column.nullable &&
				(row.column_default ?? null) === column.columnDefault
			: row.matches === true;
		return { matches, def: String(row.def) };
	}
	// pg_trigger's row (1), before (2), insert (4), and update (16) bits.
	const { rows } = await query(
		`SELECT pg_get_triggerdef(t.oid) AS def,
			t.tgtype = 23 AND t.tgenabled = 'O' AND NOT t.tgisinternal
			AND t.tgconstraint = 0 AND t.tgparentid = 0 AND t.tgnargs = 0
			AND t.tgattr::text = '' AND t.tgqual IS NULL
			AND t.tgnewtable IS NULL AND t.tgoldtable IS NULL
			AND pn.nspname = $1 AND p.proname = $4 AND p.pronargs = 0 AS matches
		FROM pg_trigger t
		JOIN pg_class c ON c.oid = t.tgrelid
		JOIN pg_namespace n ON n.oid = c.relnamespace
		JOIN pg_proc p ON p.oid = t.tgfoid
		JOIN pg_namespace pn ON pn.oid = p.pronamespace
		WHERE n.nspname = $1 AND c.relname = $2 AND t.tgname = $3`,
		[schema, table, name, functionName],
	);
	const row = rows[0];
	return row && { matches: row.matches === true, def: String(row.def) };
}

export async function applyReviewedAlter(
	query: PgQuery,
	expected: ReviewedAlterExpectation,
	runDdl?: () => Promise<number>,
): Promise<StatementReceipt> {
	const existing = await reviewedAlterState(query, expected);
	const retries = !existing && runDdl ? await runDdl() : 0;
	const state =
		existing ?? (runDdl && (await reviewedAlterState(query, expected)));
	const target = [expected.schema, expected.table, expected.name]
		.filter(Boolean)
		.join(".");
	if (!state)
		throw new RolloutError(
			`Reviewed ${expected.kind} ${target} is absent`,
			409,
		);
	if (!state.matches)
		throw new RolloutError(
			`${expected.kind} ${target} differs from the reviewed definition`,
			409,
		);
	return {
		kind: expected.kind,
		name: expected.name,
		schema: expected.schema,
		table: expected.table,
		def: state.def,
		outcome: runDdl ? (existing ? "preserved" : "created") : "verified",
		retries,
	};
}
