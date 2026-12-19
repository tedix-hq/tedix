import { readFileSync } from "node:fs";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import type { PostgresTestEngine } from "../../test/test-postgres";
import { createMigratedPostgres } from "../../test/test-postgres";
import { checkCatalogBrowseTotals, getCatalogStats } from "./categories-stats";
import { listCatalogApps } from "./list-apps";
import { listPublicCatalogSitemapSlugs } from "./sitemap-slugs";

const migration = readFileSync(
	new URL(
		"../../../drizzle-pg/20261126000000_lane6-catalog-totals-triggers/migration.sql",
		import.meta.url,
	),
	"utf8",
);

async function fixture() {
	const queries: { sql: string; params: unknown[] }[] = [];
	const { db, engine, close } = await createMigratedPostgres((sql, params) =>
		queries.push({ sql, params }),
	);
	onTestFinished(close);
	// Seed the catalog before its real migration, so the migration backfills it.
	await engine.exec(`
		DROP FUNCTION catalog_app_browse_totals_track() CASCADE;
		DROP FUNCTION catalog_app_category_totals_track() CASCADE;
		DROP INDEX catalog.app_catalog_public_browse_name_idx;
		DROP INDEX catalog.app_catalog_explore_name_idx;
	`);
	const insert = (
		id: string,
		name: string,
		developerType: string | null,
		discoverable: boolean,
		reviewStatus: string,
		shadowed: boolean,
	) =>
		engine.query(
			`INSERT INTO catalog.app_catalog
			(id, name, connector_type, developer_type, is_discoverable, status, review_status, last_synced_at, explore_shadowed)
			VALUES ($1, $2, 'MCP', $3, $4, 'ENABLED', $5, '2026-01-01', $6)`,
			[id, name, developerType, discoverable, reviewStatus, shadowed],
		);
	await insert(
		"visible",
		"Fictional Mail",
		"THIRD_PARTY",
		true,
		"RELEASED",
		false,
	);
	await insert(
		"shadowed",
		"Fictional Mail Store",
		"OAI",
		true,
		"RELEASED",
		true,
	);
	await insert(
		"pending",
		"Fictional Notes",
		"TRUSTED_PARTNER",
		true,
		"PENDING",
		false,
	);
	await insert(
		"private",
		"Fictional Private",
		"THIRD_PARTY",
		false,
		"RELEASED",
		false,
	);
	await insert("untrusted", "Fictional Unknown", null, true, "RELEASED", false);
	await engine.exec(migration);
	queries.length = 0;
	return { db, engine, insert, queries };
}

async function expectAccurate(engine: PostgresTestEngine) {
	const counts = await engine.query(`SELECT count(*)::int AS total,
		coalesce(sum((explore_shadowed = false)::int), 0)::int AS explore_total FROM catalog.app_catalog
		WHERE is_discoverable = true AND status = 'ENABLED' AND review_status = 'RELEASED'
		AND developer_type IN ('TRUSTED_PARTNER', 'OAI', 'THIRD_PARTY')`);
	const stored = await engine.query(
		"SELECT total::int, explore_total::int FROM catalog.app_catalog_browse_totals WHERE id = 'public'",
	);
	expect(stored.rows).toEqual(counts.rows);
}

async function plan(
	engine: PostgresTestEngine,
	query: { sql: string; params: unknown[] },
) {
	const rows = await engine.query<{ "QUERY PLAN": string }>(
		`EXPLAIN ${query.sql}`,
		query.params,
	);
	return rows.rows.map((row) => row["QUERY PLAN"]).join("\n");
}

describe("catalog browse totals", () => {
	it("projects the same public sitemap slugs in catalog order", async () => {
		const { engine, insert, db } = await fixture();
		await insert(
			"first-party",
			"First Party",
			"THIRD_PARTY",
			true,
			"RELEASED",
			false,
		);
		await insert(
			"second",
			"Fictional Mail",
			"THIRD_PARTY",
			true,
			"RELEASED",
			false,
		);
		await insert("empty", "No Slug", "THIRD_PARTY", true, "RELEASED", false);
		await engine.exec(`
			UPDATE catalog.app_catalog SET slug = id WHERE id <> 'empty';
			UPDATE catalog.app_catalog SET slug = '' WHERE id = 'empty';
			UPDATE catalog.app_catalog SET connector_type = 'FIRST_PARTY_ECOSYSTEM' WHERE id = 'first-party';
		`);
		const { apps } = await listCatalogApps(db, { hideShadowedVariants: true });
		const expected = apps
			.filter(
				(app) => app.slug && app.connectorType !== "FIRST_PARTY_ECOSYSTEM",
			)
			.map((app) => app.slug);
		expect(expected).toEqual(["visible", "second"]);
		expect(await listPublicCatalogSitemapSlugs(db)).toEqual(expected);
	});

	it("serves the public stats total from its primary key and detects drift and missing counters", async () => {
		const { engine, insert, db } = await fixture();
		const batch = vi.spyOn(db, "batch");
		expect((await getCatalogStats(db)).total).toBe(2);
		const totalQuery = (
			batch.mock.calls[0]?.[0] as unknown as {
				toSQL(): { sql: string; params: unknown[] };
			}[]
		)
			.map((statement) => statement.toSQL())
			.find((query) => query.sql.includes('"app_catalog_browse_totals"'));
		batch.mockRestore();
		expect(totalQuery).toBeDefined();
		await engine.exec("SET enable_seqscan = off");
		try {
			expect(await plan(engine, totalQuery!)).toContain(
				"Index Scan using app_catalog_browse_totals_pkey on app_catalog_browse_totals",
			);
		} finally {
			await engine.exec("RESET enable_seqscan");
		}
		expect((await getCatalogStats(db, true)).total).toBe(5);
		expect(await checkCatalogBrowseTotals(db)).toEqual({
			expectedTotal: 2,
			expectedExploreTotal: 1,
			storedTotal: 2,
			storedExploreTotal: 1,
			matches: true,
		});
		await insert("new-stats", "New", "OAI", true, "RELEASED", false);
		expect((await getCatalogStats(db)).total).toBe(3);
		expect((await checkCatalogBrowseTotals(db)).matches).toBe(true);
		await engine.exec(
			"UPDATE catalog.app_catalog_browse_totals SET explore_total = 999",
		);
		expect((await checkCatalogBrowseTotals(db)).matches).toBe(false);
		await engine.exec(
			"UPDATE catalog.app_catalog_browse_totals SET explore_total = 2, total = 999",
		);
		expect((await checkCatalogBrowseTotals(db)).matches).toBe(false);
		await engine.exec("DELETE FROM catalog.app_catalog_browse_totals");
		await expect(getCatalogStats(db)).rejects.toThrow(
			"Catalog browse totals migration is missing",
		);
		expect((await checkCatalogBrowseTotals(db)).storedTotal).toBeNull();
		expect((await checkCatalogBrowseTotals(db)).matches).toBe(false);
	});

	it("backfills, then maintains totals through visibility changes, inserts and deletes", async () => {
		const { engine, insert, db } = await fixture();
		await expectAccurate(engine);
		expect((await listCatalogApps(db)).total).toBe(2);
		expect(
			(await listCatalogApps(db, { hideShadowedVariants: true })).total,
		).toBe(1);
		for (const statement of [
			"UPDATE catalog.app_catalog SET review_status = 'RELEASED' WHERE id = 'pending'",
			"UPDATE catalog.app_catalog SET explore_shadowed = false WHERE id = 'shadowed'",
			"UPDATE catalog.app_catalog SET is_discoverable = true WHERE id = 'private'",
			"UPDATE catalog.app_catalog SET developer_type = 'THIRD_PARTY' WHERE id = 'untrusted'",
			"UPDATE catalog.app_catalog SET status = 'DISABLED' WHERE id = 'visible'",
			"UPDATE catalog.app_catalog SET developer_type = NULL WHERE id = 'pending'",
			"UPDATE catalog.app_catalog SET review_status = NULL WHERE id = 'private'",
			"DELETE FROM catalog.app_catalog WHERE id = 'shadowed'",
		]) {
			await engine.exec(statement);
			await expectAccurate(engine);
		}
		await insert(
			"new",
			"Fictional New",
			"THIRD_PARTY",
			true,
			"RELEASED",
			false,
		);
		await expectAccurate(engine);
		await engine.exec("DELETE FROM catalog.app_catalog");
		await expectAccurate(engine);
		expect((await listCatalogApps(db)).total).toBe(0);
	});

	it("reads one counter and an indexed page, without a catalog count or sort", async () => {
		const { engine, db, queries } = await fixture();
		await engine.exec(`
			INSERT INTO catalog.app_catalog
			(id, name, connector_type, developer_type, is_discoverable, status, review_status, last_synced_at, explore_shadowed)
			SELECT 'bulk-' || i, 'A ' || lpad(i::text, 5, '0'), 'MCP', 'THIRD_PARTY', true, 'ENABLED', 'RELEASED', '2026-01-01', i % 2 = 1
			FROM generate_series(0, 9999) AS i;
			ANALYZE catalog.app_catalog;
		`);
		for (const hideShadowedVariants of [false, true]) {
			queries.length = 0;
			const result = await listCatalogApps(db, {
				hideShadowedVariants,
				limit: 50,
				offset: 50,
			});
			expect(result.apps).toHaveLength(50);
			expect(result.total).toBe(hideShadowedVariants ? 5001 : 10002);
			expect(queries).toHaveLength(2);
			expect(queries[0]!.sql).toContain("app_catalog_browse_totals");
			expect(queries.map((query) => query.sql).join("\n")).not.toMatch(
				/count\(/i,
			);
			const detail = await plan(engine, queries[1]!);
			expect(detail).toContain(
				hideShadowedVariants
					? "app_catalog_explore_name_idx"
					: "app_catalog_public_browse_name_idx",
			);
			expect(detail).not.toMatch(/Sort/);
		}
	});

	it("keeps filtered counts exact and fails clearly if the counter is missing", async () => {
		const { engine, db } = await fixture();
		expect((await listCatalogApps(db, { developerType: "OAI" })).total).toBe(1);
		expect((await listCatalogApps(db, { includeAll: true })).total).toBe(4);
		await engine.exec("DELETE FROM catalog.app_catalog_browse_totals");
		await expect(listCatalogApps(db)).rejects.toThrow(
			"Catalog browse totals migration is missing",
		);
	});
});
