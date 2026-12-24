/**
 * Apply the bundled core Postgres schema to a local database.
 * Usage: bun scripts/apply-local-schema.ts <postgres connection url>
 * `bun run-local` passes TEDIX_LOCAL_CORE_DATABASE_URL instead.
 * Local self-host proof only; production schema changes go through the core-copy Worker.
 */
import postgres from "postgres";
import { applySchema } from "../src/schema-apply";
import { DEFERRED_BUNDLED_MIGRATIONS } from "../src/schema-rollout";

const url = process.argv[2] ?? process.env.TEDIX_LOCAL_CORE_DATABASE_URL;
if (!url) throw new Error("usage: apply-local-schema <postgres-url>");
const sql = postgres(url, { max: 1, onnotice: () => {} });
try {
	// An empty local database has no data for the deferred migrations to wait on.
	const result = await applySchema(
		async (text, params) => {
			const rows = await sql.unsafe(text, (params ?? []) as never[]);
			return { rows: [...rows] as Record<string, unknown>[] };
		},
		{ allowDeferred: Object.keys(DEFERRED_BUNDLED_MIGRATIONS) },
	);
	console.log(
		JSON.stringify({ applied: result.applied.length, total: result.total }),
	);
} finally {
	await sql.end();
}
