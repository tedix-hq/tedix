import type { PgQuery } from "../core-copy-types.ts";
import { RolloutError } from "./errors.ts";

export interface IndexState {
	schema: string;
	name: string;
	tableSchema: string;
	table: string;
	unique: boolean;
	ready: boolean;
	valid: boolean;
	live: boolean;
	def: string;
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
			i.indisunique AS is_unique,
			i.indisready AS ready,
			i.indisvalid AS valid,
			i.indislive AS live,
			pg_get_indexdef(i.indexrelid) AS def
		FROM pg_index i
		JOIN pg_class c ON c.oid = i.indexrelid
		JOIN pg_namespace n ON n.oid = c.relnamespace
		JOIN pg_class t ON t.oid = i.indrelid
		JOIN pg_namespace tn ON tn.oid = t.relnamespace
		WHERE c.relname = $1 AND n.nspname = $2`,
		[name, schema],
	);
	const row = result.rows[0];
	if (!row) return undefined;
	return {
		schema: String(row.schema),
		name: String(row.name),
		tableSchema: String(row.table_schema),
		table: String(row.table_name),
		unique: row.is_unique === true,
		ready: row.ready === true,
		valid: row.valid === true,
		live: row.live === true,
		def: String(row.def),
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
