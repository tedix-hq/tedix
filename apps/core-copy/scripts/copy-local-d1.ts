/**
 * Copy a local Miniflare D1 file into a local core Postgres database, keeping
 * rows Postgres already has. `bun run-local` seeds D1 first, so this is how
 * the seeded rows reach the Postgres core store. Local proof only.
 * Usage: TEDIX_LOCAL_CORE_DATABASE_URL=<url> bun scripts/copy-local-d1.ts <d1 sqlite file>
 */
import { DatabaseSync } from "node:sqlite";
import { copyPages, keysetSource } from "../../../scripts/db/core-copy.ts";
import type {
	CopyTable,
	PgQuery,
} from "../../../scripts/db/core-copy-types.ts";
import { hyperdriveQuery } from "../src/hyperdrive-query";
import { syncIdentitySequences } from "../src/identities";

type ColumnKind = CopyTable["columns"][string];

function columnKind(pgType: string, d1Type: string): ColumnKind {
	if (pgType === "jsonb" || pgType === "json") return "json";
	if (pgType === "boolean") return "boolean";
	if (pgType === "date" || pgType.startsWith("timestamp"))
		return /int/i.test(d1Type) ? "epoch" : "timestamp";
	return "value";
}

/**
 * The tables and columns both databases have, read from their catalogs, so a
 * copy into an older or newer schema takes what that schema can hold. The
 * session's search_path must name every schema of the core store.
 */
async function sharedTables(
	d1: DatabaseSync,
	query: PgQuery,
): Promise<{ tables: CopyTable[]; unmatched: string[] }> {
	const { rows } = await query(
		`SELECT c.relname AS "table",
			(SELECT jsonb_object_agg(a.attname, format_type(a.atttypid, NULL))
				FROM pg_attribute a
				WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
					AND a.attgenerated = '') AS columns,
			(SELECT jsonb_agg(a.attname ORDER BY a.attname)
				FROM pg_index i
				JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey)
				WHERE i.indexrelid = (
					SELECT u.indexrelid FROM pg_index u
					WHERE u.indrelid = c.oid AND u.indisunique AND u.indimmediate
						AND u.indpred IS NULL AND u.indexprs IS NULL
					ORDER BY u.indisprimary DESC, u.indnkeyatts, u.indexrelid
					LIMIT 1
				)) AS keys
		FROM pg_class c
		WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition
			AND c.relnamespace = ANY(
				SELECT oid FROM pg_namespace WHERE nspname = ANY(current_schemas(false))
			)
		ORDER BY c.relname`,
		[],
	);
	const targets = new Map(rows.map((row) => [String(row.table), row]));
	const tables: CopyTable[] = [];
	const unmatched: string[] = [];
	// Full-text indexes are virtual tables; Postgres builds its own.
	const sources = d1
		.prepare(
			"SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'tedix_drizzle_migrations' ORDER BY name",
		)
		.all();
	for (const source of sources) {
		const table = String(source.name);
		if (!d1.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get()) continue;
		const target = targets.get(table);
		const pgColumns = (target?.columns ?? {}) as Record<string, string>;
		const columns: Record<string, ColumnKind> = {};
		for (const column of d1.prepare(`PRAGMA table_xinfo("${table}")`).all()) {
			const name = String(column.name);
			const pgType = pgColumns[name];
			if (pgType) columns[name] = columnKind(pgType, String(column.type));
		}
		// Generated in Postgres; the source rowid keeps the release order.
		const sourceRowid = table === "docs_releases" ? "release_order" : undefined;
		if (sourceRowid) columns[sourceRowid] = "value";
		const keys = (target?.keys ?? []) as string[];
		if (!keys.length || keys.some((key) => !(key in columns))) {
			unmatched.push(table);
			continue;
		}
		tables.push({
			table,
			keys,
			columns,
			...(sourceRowid ? { sourceRowid } : {}),
		});
	}
	return { tables, unmatched };
}

export async function copyLocalD1(
	d1File: string,
	url: string,
	options: {
		/**
		 * Every row must arrive as it is: replaces a row the schema installed
		 * under the same key and refuses a table Postgres cannot hold.
		 */
		everything?: boolean;
	} = {},
): Promise<{ tables: number }> {
	const d1 = new DatabaseSync(d1File, { readOnly: true });
	const { query, copyQuery, end } = hyperdriveQuery(url, () => undefined);
	try {
		// Every query shares one session; catalog tables live in their own schema.
		await query("SET search_path TO public, catalog", []);
		const { tables, unmatched } = await sharedTables(d1, query);
		if (options.everything && unmatched.length)
			throw new Error(`Postgres has no place for ${unmatched.join(", ")}`);
		for (const table of tables) {
			const top = d1
				.prepare(
					`SELECT rowid AS r FROM "${table.table}" ORDER BY rowid DESC LIMIT 1`,
				)
				.get() as { r: number };
			await copyPages({
				table,
				source: keysetSource({
					id: `local-copy/${table.table}`,
					table: table.table,
					read: async (sql, params) =>
						d1.prepare(sql).all(...params) as Record<string, unknown>[],
					highWater: top.r,
				}),
				query: copyQuery,
				save: async () => {},
				insertOnly: !options.everything,
				pageSize: 100,
				pauseMs: 0,
			});
		}
		// Copied rows keep their numbers, so new ones must continue after them.
		await syncIdentitySequences(query, false);
		return { tables: tables.length };
	} finally {
		d1.close();
		await end();
	}
}

if (import.meta.main) {
	const d1File = process.argv[2];
	const url = process.env.TEDIX_LOCAL_CORE_DATABASE_URL;
	if (!d1File || !url)
		throw new Error(
			"usage: TEDIX_LOCAL_CORE_DATABASE_URL=<url> copy-local-d1 <d1 sqlite file>",
		);
	console.log(JSON.stringify(await copyLocalD1(d1File, url)));
}
