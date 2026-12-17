/**
 * Copy a local Miniflare D1 file into a local core Postgres database, keeping
 * rows Postgres already has. `bun run-local` seeds D1 first, so this is how
 * the seeded rows reach the Postgres core store. Local proof only.
 * Usage: bun scripts/copy-local-d1.ts <d1 sqlite file> <postgres connection url>
 */
import { DatabaseSync } from "node:sqlite";
import { copyPages, keysetSource } from "../../../scripts/db/core-copy.ts";
import { hyperdriveQuery } from "../src/hyperdrive-query";
import { buildCoreCopyPlan } from "./generate-plan";

export async function copyLocalD1(
	d1File: string,
	url: string,
): Promise<{ tables: number }> {
	const d1 = new DatabaseSync(d1File, { readOnly: true });
	const { query, copyQuery, end } = hyperdriveQuery(url, () => undefined);
	const { ordered } = await buildCoreCopyPlan({ namedSchemas: true });
	const present = new Set(
		d1
			.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
			.all()
			.map((row) => String(row.name)),
	);
	const read = async (sql: string, params: (string | number | null)[]) =>
		d1.prepare(sql).all(...params) as Record<string, unknown>[];
	let tables = 0;
	try {
		// Every query shares one session; catalog tables live in their own schema.
		await query("SET search_path TO public, catalog", []);
		for (const entry of ordered) {
			if (!present.has(entry.table)) continue;
			const top = d1
				.prepare(
					`SELECT rowid AS r FROM "${entry.table}" ORDER BY rowid DESC LIMIT 1`,
				)
				.get() as { r: number } | undefined;
			if (!top) continue;
			const blank = entry.blank;
			await copyPages({
				table: {
					table: entry.table,
					keys: entry.keys,
					columns: entry.columns,
					...(entry.sourceRowid ? { sourceRowid: entry.sourceRowid } : {}),
				},
				source: keysetSource({
					id: `local-copy/${entry.table}`,
					table: entry.table,
					read: blank
						? async (sql, params) =>
								(await read(sql, params)).map((row) => ({ ...row, ...blank }))
						: read,
					highWater: top.r,
				}),
				query: copyQuery,
				save: async () => {},
				insertOnly: true,
				pageSize: 100,
				pauseMs: 0,
			});
			tables += 1;
		}
	} finally {
		d1.close();
		await end();
	}
	return { tables };
}

if (import.meta.main) {
	const [d1File, url] = process.argv.slice(2);
	if (!d1File || !url)
		throw new Error("usage: copy-local-d1 <d1 sqlite file> <postgres-url>");
	console.log(JSON.stringify(await copyLocalD1(d1File, url)));
}
