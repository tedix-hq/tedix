/**
 * Build a local core Postgres store from the D1 file local mode kept it in
 * before. The schema is first installed as it was when local mode moved, which
 * is the shape the D1 file has; later migrations then change the copied rows
 * the way they changed production's.
 * Usage: TEDIX_LOCAL_CORE_DATABASE_URL=<empty database> bun scripts/carry-local-d1-forward.ts <d1 sqlite file>
 */
import { restoreDocsReleaseMarkers } from "../../../scripts/db/core-copy.ts";
import type { PgQuery } from "../../../scripts/db/core-copy-types.ts";
import { hyperdriveQuery } from "../src/hyperdrive-query";
import { backfillMemoryRecallVector } from "../src/memory-recall-backfill";
import { applySchema } from "../src/schema-apply";
import { CORE_COPY_MIGRATIONS } from "../src/migrations.generated";
import { DEFERRED_BUNDLED_MIGRATIONS } from "../src/schema-rollout";
import { copyLocalD1 } from "./copy-local-d1";

/**
 * Pairs with LAST_CORE_D1_MIGRATION in scripts/lib/local-core-postgres.ts.
 * Never move it: no D1 file can hold a later shape.
 */
export const CARRY_FORWARD_MIGRATION = "20261224144331_ship_lock_state";

function install(query: PgQuery, through?: string) {
	const migrations = through
		? CORE_COPY_MIGRATIONS.filter(({ name }) => name <= through)
		: CORE_COPY_MIGRATIONS;
	return applySchema(query, {
		migrations,
		allowDeferred: migrations
			.map(({ name }) => name)
			.filter((name) => name in DEFERRED_BUNDLED_MIGRATIONS),
	});
}

/** Values Postgres derives by trigger, which a copy does not fire. */
async function deriveValues(query: PgQuery): Promise<void> {
	for (let after: string | null = null; ;) {
		const page = await backfillMemoryRecallVector(query, 1_000, after);
		if (page.nextAfter === null) break;
		after = page.nextAfter;
	}
	const sites = await query("SELECT id FROM docs_sites", []);
	await restoreDocsReleaseMarkers(
		query,
		sites.rows.map((row) => String(row.id)),
	);
	await query(
		`INSERT INTO work_attempt_usage_facts (attempt_id, facts)
		SELECT id, work_attempt_usage_facts(metadata) FROM work_attempts
		ON CONFLICT (attempt_id) DO NOTHING`,
		[],
	);
}

export async function carryLocalD1Forward(
	d1File: string,
	url: string,
): Promise<{ tables: number }> {
	const { query, end } = hyperdriveQuery(url, () => undefined);
	try {
		await install(query, CARRY_FORWARD_MIGRATION);
		const copied = await copyLocalD1(d1File, url, { everything: true });
		await deriveValues(query);
		await install(query);
		return copied;
	} finally {
		await end();
	}
}

if (import.meta.main) {
	const d1File = process.argv[2];
	const url = process.env.TEDIX_LOCAL_CORE_DATABASE_URL;
	if (!d1File || !url)
		throw new Error(
			"usage: TEDIX_LOCAL_CORE_DATABASE_URL=<url> carry-local-d1-forward <d1 sqlite file>",
		);
	console.log(JSON.stringify(await carryLocalD1Forward(d1File, url)));
}
