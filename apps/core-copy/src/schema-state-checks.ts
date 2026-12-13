import type { PgQuery } from "../../../scripts/db/core-copy.ts";
import { RolloutError } from "./schema-rollout.ts";
import type {
	ReviewedExtensionExpectation,
	ReviewedForeignKeyExpectation,
	ReviewedIndexExpectation,
	ReviewedTableColumnExpectation,
	ReviewedTableExpectation,
} from "./schema-statements.ts";

export interface ExtensionState {
	name: string;
	schema: string;
	version: string;
}

export async function extensionState(
	query: PgQuery,
	name: string,
): Promise<ExtensionState | undefined> {
	const result = await query(
		`SELECT e.extname AS name,
			n.nspname AS schema,
			e.extversion AS version
		FROM pg_extension e
		JOIN pg_namespace n ON n.oid = e.extnamespace
		WHERE e.extname = $1`,
		[name],
	);
	const row = result.rows[0];
	if (!row) return undefined;
	return {
		name: String(row.name),
		schema: String(row.schema),
		version: String(row.version),
	};
}

export function assertExtensionMatches(
	expected: ReviewedExtensionExpectation,
	actual: ExtensionState,
): void {
	if (
		actual.name !== expected.name ||
		actual.schema !== expected.schema ||
		actual.version !== expected.version
	) {
		throw new RolloutError(
			`Extension ${expected.name} does not match approved identity/version ` +
				`(actual: ${actual.name}@${actual.version} in schema ${actual.schema}; ` +
				`expected: ${expected.name}@${expected.version} in schema ${expected.schema})`,
			409,
		);
	}
}

export interface IndexKeyState {
	pos: number;
	attnum: number;
	column: string | null;
	opclass: string | null;
	opclassSchema: string | null;
	extension: string | null;
	extensionVersion: string | null;
}

export interface IndexState {
	schema: string;
	name: string;
	tableSchema: string;
	table: string;
	method: string;
	unique: boolean;
	ready: boolean;
	valid: boolean;
	live: boolean;
	def: string;
	exprs: string | null;
	pred: string | null;
	keys: IndexKeyState[];
}

export async function indexState(
	query: PgQuery,
	name: string,
	schema: string,
): Promise<IndexState | undefined> {
	const result = await query(
		`SELECT n.nspname AS schema,
			c.relname AS name,
			tn.nspname AS table_schema,
			t.relname AS table_name,
			am.amname AS method,
			i.indisunique AS is_unique,
			i.indisready AS ready,
			i.indisvalid AS valid,
			i.indislive AS live,
			pg_get_indexdef(i.indexrelid) AS def,
			pg_get_expr(i.indexprs, i.indrelid) AS exprs,
			pg_get_expr(i.indpred, i.indrelid) AS pred,
			(
				SELECT json_agg(
					json_build_object(
						'pos', k.ord,
						'attnum', k.attnum,
						'column', a.attname,
						'opclass', opc.opcname,
						'opclassSchema', opcn.nspname,
						'extension', ext.extname,
						'extensionVersion', ext.extversion
					) ORDER BY k.ord
				)
				FROM unnest(i.indkey::int2[], i.indclass::oid[]) WITH ORDINALITY AS k(attnum, opcoid, ord)
				LEFT JOIN pg_attribute a
					ON a.attrelid = i.indrelid AND a.attnum = k.attnum AND k.attnum > 0
				LEFT JOIN pg_opclass opc ON opc.oid = k.opcoid
				LEFT JOIN pg_namespace opcn ON opcn.oid = opc.opcnamespace
				LEFT JOIN pg_depend dep
					ON dep.classid = 'pg_opclass'::regclass
					AND dep.objid = opc.oid
					AND dep.deptype = 'e'
				LEFT JOIN pg_extension ext ON ext.oid = dep.refobjid
			) AS keys
		FROM pg_index i
		JOIN pg_class c ON c.oid = i.indexrelid
		JOIN pg_namespace n ON n.oid = c.relnamespace
		JOIN pg_class t ON t.oid = i.indrelid
		JOIN pg_namespace tn ON tn.oid = t.relnamespace
		JOIN pg_am am ON am.oid = c.relam
		WHERE c.relname = $1 AND n.nspname = $2`,
		[name, schema],
	);
	const row = result.rows[0];
	if (!row) return undefined;
	const rawKeys =
		typeof row.keys === "string" ? (JSON.parse(row.keys) as unknown) : row.keys;
	const keys: IndexKeyState[] = Array.isArray(rawKeys)
		? rawKeys.map((entry) => {
				const k = entry as Record<string, unknown>;
				return {
					pos: Number(k.pos),
					attnum: Number(k.attnum),
					column:
						k.column === null || k.column === undefined
							? null
							: String(k.column),
					opclass:
						k.opclass === null || k.opclass === undefined
							? null
							: String(k.opclass),
					opclassSchema:
						k.opclassSchema === null || k.opclassSchema === undefined
							? null
							: String(k.opclassSchema),
					extension:
						k.extension === null || k.extension === undefined
							? null
							: String(k.extension),
					extensionVersion:
						k.extensionVersion === null || k.extensionVersion === undefined
							? null
							: String(k.extensionVersion),
				};
			})
		: [];
	return {
		schema: String(row.schema),
		name: String(row.name),
		tableSchema: String(row.table_schema),
		table: String(row.table_name),
		method: String(row.method),
		unique: row.is_unique === true,
		ready: row.ready === true,
		valid: row.valid === true,
		live: row.live === true,
		def: String(row.def),
		exprs:
			row.exprs === null || row.exprs === undefined ? null : String(row.exprs),
		pred: row.pred === null || row.pred === undefined ? null : String(row.pred),
		keys,
	};
}

export async function assertNoActiveBuild(
	query: PgQuery,
	name: string,
	schema: string,
): Promise<void> {
	const result = await query(
		`SELECT c.relname AS index_name, n.nspname AS schema, p.phase
		FROM pg_stat_progress_create_index p
		JOIN pg_class c ON c.oid = p.index_relid
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE c.relname = $1 AND n.nspname = $2`,
		[name, schema],
	);
	const build = result.rows[0];
	if (build)
		throw new RolloutError(
			`A CREATE INDEX build for ${schema}.${name} is already in progress ` +
				`(phase ${String(build.phase)}); inspect its progress instead of retrying`,
			409,
		);
}

/**
 * Exact, case-sensitive catalog verification for a reviewed index operation.
 * Does not strip casts or parentheses or fold SQL literal case.
 */
export function assertIndexMatches(
	expected: ReviewedIndexExpectation,
	state: IndexState,
): void {
	if (!state.ready || !state.valid || !state.live)
		throw new RolloutError(
			`Index ${state.schema}.${state.name} exists but is not usable ` +
				`(indisready=${state.ready}, indisvalid=${state.valid}, indislive=${state.live}); ` +
				`it is left in place for the owner to inspect or rebuild`,
			409,
		);
	if (
		state.schema !== expected.schema ||
		state.tableSchema !== expected.tableSchema ||
		state.table !== expected.table ||
		state.method !== expected.method ||
		state.unique !== expected.unique
	) {
		throw new RolloutError(
			`Index ${state.schema}.${state.name} has unexpected relation/method metadata ` +
				`(actual: ${state.tableSchema}.${state.table} USING ${state.method} unique=${state.unique}; ` +
				`expected: ${expected.tableSchema}.${expected.table} USING ${expected.method} unique=${expected.unique}); ` +
				`it is left in place for the owner to resolve`,
			409,
		);
	}
	if (state.def !== expected.expectedIndexDef) {
		throw new RolloutError(
			`Index ${state.schema}.${state.name} exists with a different definition ` +
				`(actual: ${state.def}; expected: ${expected.expectedIndexDef}); ` +
				`it is left in place for the owner to resolve`,
			409,
		);
	}
	if (state.exprs !== expected.expectedExprs) {
		throw new RolloutError(
			`Index ${state.schema}.${state.name} has a different expression ` +
				`(actual: ${String(state.exprs)}; expected: ${String(expected.expectedExprs)}); ` +
				`it is left in place for the owner to resolve`,
			409,
		);
	}
	if (state.pred !== expected.expectedPred) {
		throw new RolloutError(
			`Index ${state.schema}.${state.name} has a different predicate ` +
				`(actual: ${String(state.pred)}; expected: ${String(expected.expectedPred)}); ` +
				`it is left in place for the owner to resolve`,
			409,
		);
	}
	if (state.keys.length !== expected.expectedKeys.length) {
		throw new RolloutError(
			`Index ${state.schema}.${state.name} has ${state.keys.length} key(s), ` +
				`expected ${expected.expectedKeys.length}; it is left in place for the owner to resolve`,
			409,
		);
	}
	for (let i = 0; i < expected.expectedKeys.length; i += 1) {
		const exp = expected.expectedKeys[i]!;
		const act = state.keys[i]!;
		if (
			act.pos !== exp.pos ||
			act.column !== exp.column ||
			act.opclass !== exp.opclass ||
			act.opclassSchema !== exp.opclassSchema ||
			act.extension !== exp.extension ||
			act.extensionVersion !== exp.extensionVersion
		) {
			throw new RolloutError(
				`Index ${state.schema}.${state.name} key #${exp.pos} opclass/ownership mismatch ` +
					`(actual: column=${String(act.column)} opclass=${String(act.opclassSchema)}.${String(act.opclass)} ext=${String(act.extension)}@${String(act.extensionVersion)}; ` +
					`expected: column=${String(exp.column)} opclass=${exp.opclassSchema}.${exp.opclass} ext=${String(exp.extension)}@${String(exp.extensionVersion)}); ` +
					`it is left in place for the owner to resolve`,
				409,
			);
		}
	}
}

export type TableColumnState = ReviewedTableColumnExpectation;

export interface TableConstraintState {
	name: string;
	type: string;
}

export interface TableState {
	schema: string;
	name: string;
	relkind: string;
	persistence: string;
	columns: TableColumnState[];
	primaryKey: { name: string; columns: string[] } | null;
	/** Every constraint except NOT NULL rows (PostgreSQL 18 stores those in pg_constraint too). */
	constraints: TableConstraintState[];
}

function parseJsonColumn(value: unknown): unknown {
	return typeof value === "string" ? (JSON.parse(value) as unknown) : value;
}

/** Live catalog state of a table; reviewed table expectations are generated from this read. */
export async function tableState(
	query: PgQuery,
	name: string,
	schema: string,
): Promise<TableState | undefined> {
	const result = await query(
		`SELECT n.nspname AS schema,
			c.relname AS name,
			c.relkind::text AS relkind,
			c.relpersistence::text AS persistence,
			(
				SELECT json_agg(
					json_build_object(
						'name', a.attname,
						'dataType', format_type(a.atttypid, a.atttypmod),
						'udtSchema', tn.nspname,
						'udtName', t.typname,
						'nullable', NOT a.attnotnull,
						'columnDefault', pg_get_expr(d.adbin, d.adrelid),
						'identity', a.attidentity::text,
						'generated', a.attgenerated::text
					) ORDER BY a.attnum
				)
				FROM pg_attribute a
				JOIN pg_type t ON t.oid = a.atttypid
				JOIN pg_namespace tn ON tn.oid = t.typnamespace
				LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
				WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
			) AS columns,
			(
				SELECT json_build_object(
					'name', pk.conname,
					'columns', (
						SELECT json_agg(a.attname ORDER BY k.ord)
						FROM unnest(pk.conkey) WITH ORDINALITY AS k(attnum, ord)
						JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
					)
				)
				FROM pg_constraint pk
				WHERE pk.conrelid = c.oid AND pk.contype = 'p'
			) AS primary_key,
			(
				SELECT json_agg(
					json_build_object('name', con.conname, 'type', con.contype::text)
					ORDER BY con.conname
				)
				FROM pg_constraint con
				WHERE con.conrelid = c.oid AND con.contype <> 'n'
			) AS constraints
		FROM pg_class c
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE c.relname = $1 AND n.nspname = $2`,
		[name, schema],
	);
	const row = result.rows[0];
	if (!row) return undefined;
	const rawColumns = parseJsonColumn(row.columns);
	const rawPk = parseJsonColumn(row.primary_key) as {
		name: unknown;
		columns: unknown;
	} | null;
	const rawConstraints = parseJsonColumn(row.constraints);
	return {
		schema: String(row.schema),
		name: String(row.name),
		relkind: String(row.relkind),
		persistence: String(row.persistence),
		columns: Array.isArray(rawColumns)
			? rawColumns.map((entry) => {
					const col = entry as Record<string, unknown>;
					return {
						name: String(col.name),
						dataType: String(col.dataType),
						udtSchema: String(col.udtSchema),
						udtName: String(col.udtName),
						nullable: col.nullable === true,
						columnDefault:
							col.columnDefault === null || col.columnDefault === undefined
								? null
								: String(col.columnDefault),
						identity: String(col.identity ?? ""),
						generated: String(col.generated ?? ""),
					};
				})
			: [],
		primaryKey: rawPk
			? {
					name: String(rawPk.name),
					columns: Array.isArray(rawPk.columns)
						? rawPk.columns.map((column) => String(column))
						: [],
				}
			: null,
		constraints: Array.isArray(rawConstraints)
			? rawConstraints.map((entry) => {
					const con = entry as Record<string, unknown>;
					return { name: String(con.name), type: String(con.type) };
				})
			: [],
	};
}

/**
 * Exact catalog verification for a reviewed CREATE TABLE: ordinary permanent
 * table, exactly the reviewed columns in order (type, nullability, default,
 * identity, generation), the reviewed primary key, and no constraint other
 * than that key and the foreign keys the same reviewed migration adds.
 */
export function assertTableMatches(
	expected: ReviewedTableExpectation,
	state: TableState,
	allowedForeignKeys: ReadonlySet<string>,
): void {
	const where = `Table ${state.schema}.${state.name}`;
	const keep = "it is left in place for the owner to resolve";
	if (state.relkind !== "r" || state.persistence !== "p")
		throw new RolloutError(
			`${where} exists but is not an ordinary permanent table ` +
				`(relkind=${state.relkind}, relpersistence=${state.persistence}); ${keep}`,
			409,
		);
	const actualColumns = JSON.stringify(state.columns);
	const expectedColumns = JSON.stringify(
		expected.columns.map((col) => ({
			name: col.name,
			dataType: col.dataType,
			udtSchema: col.udtSchema,
			udtName: col.udtName,
			nullable: col.nullable,
			columnDefault: col.columnDefault,
			identity: col.identity,
			generated: col.generated,
		})),
	);
	if (actualColumns !== expectedColumns)
		throw new RolloutError(
			`${where} exists with different columns ` +
				`(actual: ${actualColumns}; expected: ${expectedColumns}); ${keep}`,
			409,
		);
	const actualPk = JSON.stringify(state.primaryKey);
	const expectedPk = JSON.stringify({
		name: expected.primaryKey.name,
		columns: [...expected.primaryKey.columns],
	});
	if (actualPk !== expectedPk)
		throw new RolloutError(
			`${where} has a different primary key ` +
				`(actual: ${actualPk}; expected: ${expectedPk}); ${keep}`,
			409,
		);
	const unexpected = state.constraints.filter(
		(con) =>
			!(con.type === "p" && con.name === expected.primaryKey.name) &&
			!(con.type === "f" && allowedForeignKeys.has(con.name)),
	);
	if (unexpected.length > 0)
		throw new RolloutError(
			`${where} has unreviewed constraint(s) ` +
				`${unexpected.map((con) => `${con.name} (${con.type})`).join(", ")}; ${keep}`,
			409,
		);
}

export interface ForeignKeyState {
	schema: string;
	table: string;
	name: string;
	type: string;
	validated: boolean;
	def: string;
}

/** Live catalog state of a named constraint on a table. */
export async function foreignKeyState(
	query: PgQuery,
	schema: string,
	table: string,
	name: string,
): Promise<ForeignKeyState | undefined> {
	const result = await query(
		`SELECT n.nspname AS schema,
			c.relname AS table_name,
			con.conname AS name,
			con.contype::text AS type,
			con.convalidated AS validated,
			pg_get_constraintdef(con.oid) AS def
		FROM pg_constraint con
		JOIN pg_class c ON c.oid = con.conrelid
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE con.conname = $1 AND c.relname = $2 AND n.nspname = $3`,
		[name, table, schema],
	);
	const row = result.rows[0];
	if (!row) return undefined;
	return {
		schema: String(row.schema),
		table: String(row.table_name),
		name: String(row.name),
		type: String(row.type),
		validated: row.validated === true,
		def: String(row.def),
	};
}

/** Exact pg_get_constraintdef match for a reviewed foreign key, which must be validated. */
export function assertForeignKeyMatches(
	expected: ReviewedForeignKeyExpectation,
	state: ForeignKeyState,
): void {
	const where = `Constraint ${state.name} on ${state.schema}.${state.table}`;
	if (
		state.type !== "f" ||
		!state.validated ||
		state.def !== expected.expectedDef
	)
		throw new RolloutError(
			`${where} differs from the reviewed foreign key ` +
				`(actual: type=${state.type} convalidated=${state.validated} ${state.def}; ` +
				`expected: type=f convalidated=true ${expected.expectedDef}); ` +
				`it is left in place for the owner to resolve`,
			409,
		);
}
