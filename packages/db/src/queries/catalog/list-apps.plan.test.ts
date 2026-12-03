import type { DatabaseSync } from "node:sqlite";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../../client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { listCatalogApps, type ListCatalogAppsOptions } from "./list-apps";

const PUBLIC = `developer_type IN ('TRUSTED_PARTNER', 'OAI', 'THIRD_PARTY')
	AND is_discoverable = 1 AND status = 'ENABLED' AND review_status = 'RELEASED'`;
const APPS = 4_000;

/**
 * A catalog with one large category (Finance, about half of it, stored under
 * two spellings), one small one (Design, 23 apps) and the rest spread over
 * three more. Every way an app can be hidden from the public list occurs in
 * every category, and some Finance apps share a name.
 */
function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const insert = sqlite.prepare(`INSERT INTO app_catalog
		(id, name, connector_type, developer_type, is_discoverable, status, review_status, last_synced_at,
		 explore_shadowed, category, health_status, has_writes, source_created_at)
		VALUES (?, ?, 'MCP', ?, ?, ?, ?, '2026-01-01', ?, ?, ?, ?, ?)`);
	for (let i = 0; i < APPS; i++) {
		const category =
			i % 173 === 0
				? "DESIGN"
				: i % 2 === 0
					? i % 4 === 0
						? "FINANCE"
						: "finance"
					: ["PRODUCTIVITY", "TRAVEL", "HEALTH"][i % 3]!;
		insert.run(
			`app-${String(i).padStart(5, "0")}`,
			// Names are spread over the alphabet independently of the category;
			// every 97th app repeats its neighbour's name.
			`App ${String(((i - (i % 97 === 1 ? 2 : 0)) * 7919) % APPS).padStart(5, "0")}`,
			i % 53 === 0 ? null : i % 7 === 0 ? "OAI" : "THIRD_PARTY",
			i % 41 === 0 ? 0 : 1,
			i % 37 === 0 ? "DISABLED" : "ENABLED",
			i % 31 === 0 ? "PENDING" : "RELEASED",
			i % 5 === 0 ? 1 : 0,
			category,
			i % 3 === 0 ? "healthy" : i % 3 === 1 ? "unknown" : "degraded",
			i % 2,
			// Unique, so a page by date has one order.
			i % 11 === 0
				? null
				: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(),
		);
	}
	sqlite.exec("PRAGMA query_only = ON");
	const db = createDbClient(createD1Facade(sqlite));
	return { sqlite, db };
}

/** The same list read with plain SQL, no index named and no paging tricks. */
function expected(sqlite: DatabaseSync, options: ListCatalogAppsOptions) {
	const where = [
		PUBLIC,
		options.hideShadowedVariants ? "explore_shadowed = 0" : "1",
		options.category === "FINANCE"
			? "category IN ('FINANCE','finance','Finance')"
			: options.category
				? `category = '${options.category}'`
				: "1",
		options.healthStatus ? `health_status = '${options.healthStatus}'` : "1",
		options.hasWrites === undefined
			? "1"
			: `has_writes = ${Number(options.hasWrites)}`,
	].join(" AND ");
	const direction = options.sortDir === "desc" ? "DESC" : "ASC";
	const order =
		options.sortBy === "sourceCreatedAt"
			? "coalesce(source_created_at, json_extract(first_seen, '$.at')) DESC, name ASC"
			: `name ${direction}, rowid ${direction}`;
	const { total } = sqlite
		.prepare(`SELECT count(*) AS total FROM app_catalog WHERE ${where}`)
		.get() as { total: number };
	const ids = sqlite
		.prepare(
			`SELECT id FROM app_catalog WHERE ${where} ORDER BY ${order} LIMIT ${options.limit ?? 100} OFFSET ${options.offset ?? 0}`,
		)
		.all()
		.map((row) => String(row.id));
	return { total, ids };
}

const FINANCE = { category: "FINANCE", hideShadowedVariants: true } as const;

describe("filtered public catalog pages", () => {
	let catalog: ReturnType<typeof fixture>;
	beforeAll(() => {
		catalog = fixture();
	});

	it.each<[string, ListCatalogAppsOptions]>([
		["with store variants", { category: "FINANCE", limit: 6 }],
		["descending", { ...FINANCE, limit: 24, sortDir: "desc" }],
		["past the last page", { ...FINANCE, limit: 50, offset: 5_000 }],
		[
			"a small category, second page",
			{ category: "DESIGN", hideShadowedVariants: true, limit: 6, offset: 6 },
		],
		["a category and a capability", { ...FINANCE, hasWrites: false, limit: 6 }],
		[
			"a category and a health status",
			{ ...FINANCE, healthStatus: "healthy", limit: 6 },
		],
		[
			"recently added healthy apps",
			{
				healthStatus: "healthy",
				hideShadowedVariants: true,
				sortBy: "sourceCreatedAt",
				limit: 24,
			},
		],
		[
			"a category by date",
			{ ...FINANCE, sortBy: "sourceCreatedAt", limit: 24, offset: 24 },
		],
	])("returns the same apps and total for %s", async (_name, options) => {
		const { sqlite, db } = catalog;
		const result = await listCatalogApps(db, options);
		const reference = expected(sqlite, options);
		expect(result.total).toBe(reference.total);
		expect(result.apps.map((app) => app.id)).toEqual(reference.ids);
		// Nothing a visitor may not see is ever on a page.
		for (const app of result.apps)
			expect(app).toMatchObject({
				isDiscoverable: true,
				status: "ENABLED",
				reviewStatus: "RELEASED",
			});
	});
	it("returns an empty page and zero total for an absent category", async () => {
		const { db } = catalog;
		expect(await listCatalogApps(db, { category: "FOOD", limit: 6 })).toEqual({
			apps: [],
			total: 0,
		});
	});

	it("counts normalized search matches within the requested health status", async () => {
		const { sqlite, db } = catalog;
		const result = await listCatalogApps(db, {
			search: " APP 000 ",
			healthStatus: "healthy",
			hideShadowedVariants: true,
		});
		const reference = sqlite
			.prepare(`SELECT count(*) AS total FROM app_catalog
			WHERE ${PUBLIC} AND explore_shadowed = 0 AND health_status = 'healthy'
			AND LOWER(name) LIKE '%app 000%'`)
			.get();
		expect(result.total).toBe(reference!.total);
	});
});
