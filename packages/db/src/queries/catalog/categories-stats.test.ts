import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vite-plus/test";
import { createDbClient } from "../../client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedPostgres } from "../../test/test-postgres";
import { getCatalogCategories, getCatalogStats } from "./categories-stats";

interface AppOptions {
	category?: string | null;
	connector?: string;
	developer?: string;
	status?: string;
	review?: string;
	discoverable?: boolean;
	interactive?: boolean;
	writes?: boolean;
}

async function fixture() {
	const queries: { sql: string; params: unknown[] }[] = [];
	const { db, engine, close } = await createMigratedPostgres((sql, params) =>
		queries.push({ sql, params }),
	);
	onTestFinished(close);
	return {
		db,
		engine,
		queries,
		/** Remove what the totals migration creates, so it can be applied again. */
		async dropTotals() {
			await engine.exec(`
				DROP FUNCTION catalog_app_browse_totals_track() CASCADE;
				DROP FUNCTION catalog_app_category_totals_track() CASCADE;
				DROP INDEX catalog.app_catalog_public_browse_name_idx;
				DROP INDEX catalog.app_catalog_explore_name_idx;
			`);
		},
		async applyTotalsMigration() {
			await engine.exec(
				readFileSync(
					new URL(
						"../../../drizzle-pg/20261126000000_lane6-catalog-totals-triggers/migration.sql",
						import.meta.url,
					),
					"utf8",
				),
			);
		},
		async explain(query: { sql: string; params: unknown[] }) {
			await engine.exec(
				"SET enable_seqscan = off; SET enable_bitmapscan = off",
			);
			try {
				const rows = await engine.query<{ "QUERY PLAN": string }>(
					`EXPLAIN ${query.sql}`,
					query.params,
				);
				return rows.rows.map((row) => row["QUERY PLAN"]).join("\n");
			} finally {
				await engine.exec("RESET enable_seqscan; RESET enable_bitmapscan");
			}
		},
		async addApp(
			id: string,
			{
				category = "BUSINESS",
				connector = "MCP",
				developer = "OAI",
				status = "ENABLED",
				review = "RELEASED",
				discoverable = true,
				interactive = false,
				writes = false,
			}: AppOptions = {},
		) {
			await engine.query(
				`INSERT INTO catalog.app_catalog (
					id, name, connector_type, developer_type, status, review_status,
					is_discoverable, category, has_interactive, has_writes, last_synced_at
				) VALUES ($1, $1, $2, $3, $4, $5, $6, $7, $8, $9, '2026-01-01')`,
				[
					id,
					connector,
					developer,
					status,
					review,
					discoverable,
					category,
					interactive,
					writes,
				],
			);
		},
	};
}

it("counts public apps and capabilities across indexed listing pages even when the first page is hidden", async () => {
	const { db, engine, addApp, queries, explain } = await fixture();
	await addApp("public", { interactive: true, writes: true });
	await addApp("interactive", { developer: "THIRD_PARTY", interactive: true });
	await addApp("partner", { developer: "TRUSTED_PARTNER" });
	await addApp("non-mcp", { connector: "OPENAPI" });
	await addApp("hidden", {
		discoverable: false,
		interactive: true,
		writes: true,
	});
	await addApp("disabled", {
		status: "DISABLED",
		interactive: true,
		writes: true,
	});
	await addApp("draft", { review: "DRAFT", interactive: true, writes: true });
	await addApp("untrusted", {
		developer: "COMMUNITY",
		interactive: true,
		writes: true,
	});
	await engine.exec(`
		INSERT INTO catalog.app_catalog_store_listings (id, catalog_app_id, source, source_app_id, last_synced_at)
		SELECT lpad(i::text, 5, '0'),
			CASE WHEN i < 1000 THEN 'hidden' ELSE 'public' END,
			CASE WHEN i < 1000 THEN 'claude' WHEN i < 2000 THEN 'chatgpt' ELSE 'official' END,
			lpad(i::text, 5, '0'), '2026-01-01'
		FROM generate_series(0, 2504) AS i;
		INSERT INTO catalog.app_catalog_store_listings (id, catalog_app_id, source, source_app_id, last_synced_at)
		VALUES ('disabled', 'disabled', 'disabled', 'disabled', '2026-01-01');
	`);

	await expect(getCatalogStats(db)).resolves.toEqual({
		total: 4,
		mcp: 3,
		withInteractive: 2,
		withWrites: 1,
		sourceBreakdown: [
			{ source: "chatgpt", count: 1000 },
			{ source: "official", count: 505 },
		],
	});
	expect((await getCatalogStats(db, true)).sourceBreakdown).toEqual([
		{ source: "chatgpt", count: 1000 },
		{ source: "claude", count: 1000 },
		{ source: "disabled", count: 1 },
		{ source: "official", count: 505 },
	]);

	const listingQueries = [
		...new Map(
			queries
				.filter((query) => query.sql.includes('"app_catalog_store_listings"'))
				.map((query) => [query.sql, query]),
		).values(),
	];
	expect(listingQueries.length).toBeGreaterThan(0);
	const plans: string[] = [];
	for (const query of listingQueries) plans.push(await explain(query));
	for (const plan of plans) {
		// The page is limited before the catalog join, which seeks by id.
		expect(plan).toMatch(
			/Index (?:Only )?Scan using app_catalog_store_listings_pkey/,
		);
		expect(plan).toMatch(/Index (?:Only )?Scan using app_catalog_pkey/);
		expect(plan).not.toContain("Seq Scan");
	}
	expect(plans.some((plan) => /Index Cond: \(id > /.test(plan))).toBe(true);
});

it("leaves out a listing whose catalog app no longer exists", async () => {
	// Stays on D1: Postgres foreign keys cannot hold a listing without its app.
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	sqlite.exec(`
		CREATE TABLE app_catalog (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			connector_type TEXT NOT NULL,
			developer_type TEXT,
			status TEXT,
			review_status TEXT,
			is_discoverable INTEGER,
			category TEXT,
			has_interactive INTEGER,
			has_writes INTEGER,
			explore_shadowed INTEGER NOT NULL DEFAULT 0
		);
		CREATE TABLE app_catalog_store_listings (
			id TEXT PRIMARY KEY,
			catalog_app_id TEXT NOT NULL,
			source TEXT NOT NULL
		);
		INSERT INTO app_catalog (id, name, connector_type, developer_type, status, review_status, is_discoverable, category)
		VALUES ('public', 'public', 'MCP', 'OAI', 'ENABLED', 'RELEASED', 1, 'BUSINESS');
		INSERT INTO app_catalog_store_listings (id, catalog_app_id, source) VALUES
			('listing', 'public', 'official'),
			('orphan', 'missing', 'orphan');
	`);
	sqlite.exec(
		readFileSync(
			new URL(
				"../../../drizzle/20261012225830_catalog-browse-totals/migration.sql",
				import.meta.url,
			),
			"utf8",
		),
	);
	const db = createDbClient(createD1Facade(sqlite));
	for (const includeUntrusted of [false, true]) {
		expect(
			(await getCatalogStats(db, includeUntrusted)).sourceBreakdown,
		).toEqual([{ source: "official", count: 1 }]);
	}
});

it("backfills category totals and keeps them current through app changes", async () => {
	const {
		db,
		engine,
		addApp,
		queries,
		explain,
		dropTotals,
		applyTotalsMigration,
	} = await fixture();
	// Seed before the real migration, so it backfills populated rows.
	await dropTotals();
	await addApp("one");
	await addApp("two", { category: "DESIGN", developer: "THIRD_PARTY" });
	await addApp("uncategorized", {
		category: null,
		developer: "TRUSTED_PARTNER",
	});
	await addApp("hidden", { discoverable: false });
	await addApp("disabled", { status: "DISABLED" });
	await addApp("draft", { review: "DRAFT" });
	await addApp("untrusted", { developer: "COMMUNITY" });
	await applyTotalsMigration();
	queries.length = 0;

	const business = { name: "BUSINESS", label: "Business", count: 1 };
	const design = { name: "DESIGN", label: "Design", count: 1 };
	await expect(getCatalogCategories(db)).resolves.toEqual([business, design]);
	expect(queries.length).toBeGreaterThan(0);
	const plans: string[] = [];
	for (const query of queries) plans.push(await explain(query));
	const plan = plans.join("\n");
	expect(plan).toMatch(
		/Index (?:Only )?Scan Backward using app_catalog_category_total_idx on app_catalog_category_totals/,
	);
	expect(plan).not.toMatch(/\bon app_catalog(?:\s|$)|Sort/m);

	await addApp("new");
	await expect(getCatalogCategories(db)).resolves.toEqual([
		{ ...business, count: 2 },
		design,
	]);
	for (const [change, expected] of [
		[
			"UPDATE catalog.app_catalog SET category = 'DESIGN' WHERE id = 'one'",
			[{ ...design, count: 2 }, business],
		],
		[
			"UPDATE catalog.app_catalog SET category = NULL WHERE id = 'two'",
			[business, design],
		],
		[
			"UPDATE catalog.app_catalog SET is_discoverable = false WHERE id = 'one'",
			[business],
		],
		[
			"UPDATE catalog.app_catalog SET is_discoverable = true WHERE id = 'one'",
			[business, design],
		],
		[
			"UPDATE catalog.app_catalog SET developer_type = 'COMMUNITY' WHERE id = 'one'",
			[business],
		],
		[
			"UPDATE catalog.app_catalog SET developer_type = 'OAI' WHERE id = 'one'",
			[business, design],
		],
		[
			"UPDATE catalog.app_catalog SET status = 'DISABLED' WHERE id = 'one'",
			[business],
		],
		[
			"UPDATE catalog.app_catalog SET status = 'ENABLED', review_status = NULL WHERE id = 'one'",
			[business],
		],
		[
			"UPDATE catalog.app_catalog SET review_status = 'RELEASED' WHERE id = 'one'",
			[business, design],
		],
		[
			"UPDATE catalog.app_catalog SET developer_type = NULL WHERE id = 'one'",
			[business],
		],
		["DELETE FROM catalog.app_catalog", []],
	] as const) {
		await engine.exec(change);
		await expect(getCatalogCategories(db), change).resolves.toEqual(expected);
	}
});
