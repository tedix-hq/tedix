import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vite-plus/test";
import { createDbClient } from "../../client";
import { createD1Facade } from "../../test/d1-facade";
import { getCatalogCategories, getCatalogStats } from "./categories-stats";

function fixture() {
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
	`);
	const insertApp = sqlite.prepare(`
		INSERT INTO app_catalog (
			id, name, connector_type, developer_type, status, review_status,
			is_discoverable, category, has_interactive, has_writes
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`);
	const insertListing = sqlite.prepare(
		"INSERT INTO app_catalog_store_listings (id, catalog_app_id, source) VALUES (?, ?, ?)",
	);
	const queries: string[] = [];
	const db = createDbClient(
		createD1Facade({
			exec: (query) => sqlite.exec(query),
			prepare(query) {
				queries.push(query);
				return sqlite.prepare(query);
			},
		}),
	);
	return {
		db,
		sqlite,
		queries,
		applyMigration(directory: string) {
			sqlite.exec(
				readFileSync(
					new URL(
						`../../../drizzle/${directory}/migration.sql`,
						import.meta.url,
					),
					"utf8",
				),
			);
		},
		explain(query: string) {
			const bindings = Array((query.match(/\?/g) ?? []).length).fill(null);
			return sqlite
				.prepare(`EXPLAIN QUERY PLAN ${query}`)
				.all(...bindings)
				.map((row) => row.detail)
				.join(" | ");
		},
		addApp(
			id: string,
			{
				category = "BUSINESS" as string | null,
				connector = "MCP",
				developer = "OAI",
				status = "ENABLED",
				review = "RELEASED",
				discoverable = 1,
				interactive = 0,
				writes = 0,
			} = {},
		) {
			insertApp.run(
				id,
				id,
				connector,
				developer,
				status,
				review,
				discoverable,
				category,
				interactive,
				writes,
			);
		},
		insertListing,
	};
}

it("counts public apps and capabilities across indexed listing pages even when the first page is hidden", async () => {
	const { db, applyMigration, addApp, insertListing, queries, explain } =
		fixture();
	applyMigration("20261012225830_catalog-browse-totals");
	addApp("public", { interactive: 1, writes: 1 });
	addApp("interactive", { developer: "THIRD_PARTY", interactive: 1 });
	addApp("partner", { developer: "TRUSTED_PARTNER" });
	addApp("non-mcp", { connector: "OPENAPI" });
	addApp("hidden", { discoverable: 0, interactive: 1, writes: 1 });
	addApp("disabled", { status: "DISABLED", interactive: 1, writes: 1 });
	addApp("draft", { review: "DRAFT", interactive: 1, writes: 1 });
	addApp("untrusted", { developer: "COMMUNITY", interactive: 1, writes: 1 });

	for (let i = 0; i < 2505; i++) {
		insertListing.run(
			String(i).padStart(5, "0"),
			i < 1000 ? "hidden" : "public",
			i < 1000 ? "claude" : i < 2000 ? "chatgpt" : "official",
		);
	}
	insertListing.run("disabled", "disabled", "disabled");
	insertListing.run("orphan", "missing", "orphan");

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

	const listingQueries = queries.filter((query) =>
		query.includes('"app_catalog_store_listings"'),
	);
	const plans = [...new Set(listingQueries)].map(explain);
	for (const plan of plans) {
		expect(plan).toMatch(/(?:MATERIALIZE|CO-ROUTINE) listing_page/);
		expect(plan).toMatch(/SEARCH app_catalog USING .* \(id=\?\) LEFT-JOIN/);
	}
	expect(
		plans.some((plan) =>
			plan.includes(
				"SEARCH app_catalog_store_listings USING INDEX sqlite_autoindex_app_catalog_store_listings_1 (id>?)",
			),
		),
	).toBe(true);
});

it("backfills category totals and keeps them current through app changes", async () => {
	const { db, sqlite, applyMigration, addApp, queries, explain } = fixture();
	addApp("one");
	addApp("two", { category: "DESIGN", developer: "THIRD_PARTY" });
	addApp("uncategorized", { category: null, developer: "TRUSTED_PARTNER" });
	addApp("hidden", { discoverable: 0 });
	addApp("disabled", { status: "DISABLED" });
	addApp("draft", { review: "DRAFT" });
	addApp("untrusted", { developer: "COMMUNITY" });
	applyMigration("20261118151634_catalog-category-totals");
	applyMigration("20261118152346_catalog-category-total-index");

	const business = { name: "BUSINESS", label: "Business", count: 1 };
	const design = { name: "DESIGN", label: "Design", count: 1 };
	await expect(getCatalogCategories(db)).resolves.toEqual([business, design]);
	const plan = queries.map(explain).join(" | ");
	expect(plan).toContain(
		"SEARCH app_catalog_category_totals USING COVERING INDEX app_catalog_category_total_idx (total>?)",
	);
	expect(plan).not.toMatch(/(?:SCAN|SEARCH) app_catalog\b|TEMP B-TREE/);

	addApp("new");
	await expect(getCatalogCategories(db)).resolves.toEqual([
		{ ...business, count: 2 },
		design,
	]);
	for (const [change, expected] of [
		[
			"UPDATE app_catalog SET category = 'DESIGN' WHERE id = 'one'",
			[{ ...design, count: 2 }, business],
		],
		[
			"UPDATE app_catalog SET category = NULL WHERE id = 'two'",
			[business, design],
		],
		["UPDATE app_catalog SET is_discoverable = 0 WHERE id = 'one'", [business]],
		[
			"UPDATE app_catalog SET is_discoverable = 1 WHERE id = 'one'",
			[business, design],
		],
		[
			"UPDATE app_catalog SET developer_type = 'COMMUNITY' WHERE id = 'one'",
			[business],
		],
		[
			"UPDATE app_catalog SET developer_type = 'OAI' WHERE id = 'one'",
			[business, design],
		],
		["UPDATE app_catalog SET status = 'DISABLED' WHERE id = 'one'", [business]],
		[
			"UPDATE app_catalog SET status = 'ENABLED', review_status = NULL WHERE id = 'one'",
			[business],
		],
		[
			"UPDATE app_catalog SET review_status = 'RELEASED' WHERE id = 'one'",
			[business, design],
		],
		[
			"UPDATE app_catalog SET developer_type = NULL WHERE id = 'one'",
			[business],
		],
		["DELETE FROM app_catalog", []],
	] as const) {
		sqlite.exec(change);
		await expect(getCatalogCategories(db), change).resolves.toEqual(expected);
	}
});
