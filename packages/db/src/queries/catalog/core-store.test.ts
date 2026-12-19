import { fileURLToPath } from "node:url";
import type { PGlite } from "@electric-sql/pglite";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { createDbClient, type DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { apps as schemaApps } from "../../schema/apps";
import {
	appCatalog as schemaAppCatalog,
	appCatalogBrowseTotals as schemaAppCatalogBrowseTotals,
	appCatalogCategoryTotals as schemaAppCatalogCategoryTotals,
	appCatalogStoreListings as schemaStoreListings,
} from "../../schema/catalog";
import { appCatalogMcpTools as schemaAppCatalogMcpTools } from "../../schema/catalog-mcp";
import { organizations as schemaOrganizations } from "../../schema/organizations";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { createMigratedStore } from "../../test/migrated-stores";
import { createPGliteFacade } from "../../test/pglite-facade";
import { collectStaleLastSeenIssues } from "./catalog-quality-issues";
import {
	checkCatalogBrowseTotals,
	getCatalogCategories,
	getCatalogStats,
} from "./categories-stats";
import { listCatalogBrowsePage } from "./browse-page";
import { listCatalogApps } from "./list-apps";
import {
	refreshCatalogShadowedVariants,
	refreshCatalogShadowedVariantsForApps,
} from "./vendor-shadow-refresh";

const stores = ["d1", "postgres"] as const;

it("counts stale catalog rows the same in UTC and America/New_York", async () => {
	const { db, engine, close } = await createMigratedStore("postgres");
	try {
		const catalogAppId = "stale-time-zone";
		const detectedAt = new Date().toISOString();
		await db.insert(coreTable(db, schemaAppCatalog)).values({
			id: catalogAppId,
			name: "Fictional time zone test app",
			connectorType: "MCP",
			status: "ENABLED",
			lastSyncedAt: detectedAt,
		});
		const minuteMs = 60_000;
		const cutoff = Date.parse(detectedAt) - 24 * 60 * minuteMs;
		await db.insert(coreTable(db, schemaAppCatalogMcpTools)).values(
			[-30, 30].map((minutesFromCutoff) => ({
				id: `stale-time-zone-${minutesFromCutoff}`,
				catalogAppId,
				toolName: `tool_${minutesFromCutoff}`,
				detectedAt,
				lastSeenAt: new Date(
					cutoff + minutesFromCutoff * minuteMs,
				).toISOString(),
			})),
		);

		const options = { catalogAppId, staleLastSeenDays: 1 };
		await engine!.exec("SET TIME ZONE 'UTC'");
		const utcIssues = await collectStaleLastSeenIssues(db, options);
		expect(utcIssues.map(({ count }) => count)).toEqual([1]);

		await engine!.exec("SET TIME ZONE 'America/New_York'");
		expect(await collectStaleLastSeenIssues(db, options)).toEqual(utcIssues);
	} finally {
		await close();
	}
}, 30_000);

async function applyPostgresMigrations(engine: {
	exec: (sql: string) => Promise<unknown>;
}) {
	for (const migration of readMigrationFiles({
		migrationsFolder: fileURLToPath(
			new URL("../../../drizzle-pg", import.meta.url),
		),
	}))
		for (const ddl of migration.sql) await engine.exec(ddl);
}

for (const store of stores) {
	describe(`catalog core store: ${store}`, () => {
		let db: DbClient;
		let close: () => void | Promise<void>;
		let engine: PGlite | undefined;
		const appCatalog = () => coreTable(db, schemaAppCatalog);
		const browseTotals = () => coreTable(db, schemaAppCatalogBrowseTotals);
		const categoryTotals = () => coreTable(db, schemaAppCatalogCategoryTotals);

		function insertApp(id: string, overrides: Record<string, unknown> = {}) {
			return db.insert(appCatalog()).values({
				id,
				name: `Fictional ${id}`,
				connectorType: "MCP",
				developerType: "THIRD_PARTY",
				isDiscoverable: true,
				status: "ENABLED",
				reviewStatus: "RELEASED",
				lastSyncedAt: "2026-01-01",
				exploreShadowed: false,
				...overrides,
			} as never);
		}

		beforeAll(async () => {
			if (store === "d1") {
				const sqlite = createMigratedSqlite();
				db = createDbClient(createD1Facade(sqlite));
				close = () => sqlite.close();
			} else {
				const fixture = await createPGliteFacade();
				db = fixture.db;
				close = fixture.close;
				engine = fixture.engine;
				await applyPostgresMigrations(fixture.engine);
			}
		});

		afterAll(async () => {
			await close();
		});

		it("maintains browse and category totals across inserts, updates and deletes", async () => {
			await insertApp("visible-a", { category: "FINANCE" });
			await insertApp("visible-b", {
				category: "FINANCE",
				exploreShadowed: true,
			});
			await insertApp("visible-c", { category: "PRODUCTIVITY" });
			await insertApp("hidden-dev", { developerType: null });
			await insertApp("pending", { reviewStatus: "PENDING" });

			expect(
				await db
					.select()
					.from(browseTotals())
					.where(eq(browseTotals().id, "public")),
			).toEqual([{ id: "public", total: 3, exploreTotal: 2 }]);

			expect(
				await db
					.select()
					.from(categoryTotals())
					.orderBy(categoryTotals().category),
			).toEqual([
				{ category: "FINANCE", total: 2 },
				{ category: "PRODUCTIVITY", total: 1 },
			]);

			await db
				.update(appCatalog())
				.set({ status: "DISABLED" })
				.where(eq(appCatalog().id, "visible-c"));
			await db.delete(appCatalog()).where(eq(appCatalog().id, "visible-a"));

			expect(await db.select().from(browseTotals())).toEqual([
				{ id: "public", total: 1, exploreTotal: 0 },
			]);
			expect(
				await db
					.select()
					.from(categoryTotals())
					.orderBy(categoryTotals().category),
			).toEqual([
				{ category: "FINANCE", total: 1 },
				{ category: "PRODUCTIVITY", total: 0 },
			]);

			expect((await checkCatalogBrowseTotals(db)).matches).toBe(true);
			const stats = await getCatalogStats(db);
			expect(stats.total).toBe(1);
			expect(stats.mcp).toBe(1);
			const categories = await getCatalogCategories(db);
			expect(categories).toEqual([
				{ name: "FINANCE", label: "Finance", count: 1 },
			]);
		});

		it("lists public apps and refreshes shadowed vendor variants on both stores", async () => {
			await insertApp("vendor-run", {
				name: "Vendor Mail",
				website: "https://vendor.example",
				mcpToolCount: 3,
				category: "FINANCE",
			});
			await insertApp("vendor-card", {
				name: "Vendor Mail",
				website: "https://vendor.example",
				connectorType: "FIRST_PARTY_ECOSYSTEM",
				category: "FINANCE",
			});
			await insertApp("vendor-plain", {
				name: "Vendor Notes",
				website: "https://other.example",
				category: "PRODUCTIVITY",
			});

			const refreshed = await refreshCatalogShadowedVariants(db);
			expect(refreshed.flagged).toBe(1);
			// visible-b has no vendor key, so the refresh clears its stale flag.
			expect(refreshed.cleared).toBe(1);

			const { apps } = await listCatalogApps(db, {
				hideShadowedVariants: true,
			});
			const ids = apps.map((app) => app.id);
			expect(ids).toContain("vendor-run");
			expect(ids).toContain("vendor-plain");
			expect(ids).not.toContain("vendor-card");

			expect((await checkCatalogBrowseTotals(db)).matches).toBe(true);

			// A scan empties the only stocked sibling. Refreshing the scanned app
			// must unhide the other card without sweeping unrelated vendor groups.
			await db
				.update(appCatalog())
				.set({ mcpToolCount: 0 })
				.where(eq(appCatalog().id, "vendor-run"));
			await db
				.update(appCatalog())
				.set({ exploreShadowed: true })
				.where(eq(appCatalog().id, "vendor-plain"));
			expect(
				await refreshCatalogShadowedVariantsForApps(db, ["vendor-run"]),
			).toEqual({ flagged: 0, cleared: 1 });
			const { apps: refreshedApps } = await listCatalogApps(db, {
				hideShadowedVariants: true,
			});
			const refreshedIds = refreshedApps.map((app) => app.id);
			expect(refreshedIds).toContain("vendor-card");
			expect(refreshedIds).not.toContain("vendor-plain");
		});

		it("reads the browse page with its primary listing and base app in one round trip", async () => {
			await insertApp("page-app", { name: "A Fictional Page App" });
			await insertApp("page-hidden", {
				name: "A Fictional Hidden App",
				isDiscoverable: false,
			});
			await db.insert(coreTable(db, schemaStoreListings)).values([
				{
					id: "page-store",
					catalogAppId: "page-app",
					source: "chatgpt",
					sourceAppId: "store",
					regions: ["US"],
					lastSyncedAt: "2026-01-01",
				},
				{
					id: "page-official",
					catalogAppId: "page-app",
					source: "official",
					sourceAppId: "official",
					regions: ["DE"],
					lastSyncedAt: "2026-01-01",
				},
			]);
			await db.insert(coreTable(db, schemaOrganizations)).values([
				{ id: "page-fleet", name: "Page Fleet", slug: "page-fleet" },
				{ id: "page-tenant", name: "Page Tenant", slug: "page-tenant" },
			]);
			const apps = coreTable(db, schemaApps);
			await db.insert(apps).values({
				id: "page-base",
				organizationId: "page-fleet",
				name: "Base",
				slug: "page-base",
				catalogAppId: "page-app",
				metadata: { mcpConfig: { autoSync: true } },
			});
			await db.insert(apps).values({
				id: "page-fork",
				organizationId: "page-tenant",
				name: "Fork",
				slug: "page-fork",
				catalogAppId: "page-app",
				sourceAppId: "page-base",
				metadata: { mcpConfig: { autoSync: false } },
			});
			const options = { limit: 1, hideShadowedVariants: true };
			const expected = await listCatalogApps(db, options);
			const batch = vi.spyOn(db, "batch");
			const query = engine && vi.spyOn(engine, "query");
			try {
				const page = await listCatalogBrowsePage(db, options);
				if (query) {
					expect(query).toHaveBeenCalledTimes(1);
					expect(batch).not.toHaveBeenCalled();
					query.mockClear();
				} else {
					expect(batch).toHaveBeenCalledTimes(1);
					expect(batch.mock.calls[0]?.[0]).toHaveLength(2);
				}
				expect(page).toMatchObject({
					total: expected.total,
					roundTrips: 1,
					apps: [
						{
							...expected.apps[0],
							id: "page-app",
							primaryListing: {
								source: "official",
								sourceAppId: "official",
								regions: ["DE"],
							},
							baseAppMetadata: { mcpConfig: { autoSync: true } },
						},
					],
				});
				await expect(
					listCatalogBrowsePage(db, { ...options, offset: expected.total }),
				).resolves.toEqual({
					apps: [],
					total: expected.total,
					roundTrips: engine ? 2 : 1,
				});
				if (query) expect(query).toHaveBeenCalledTimes(2);
			} finally {
				batch.mockRestore();
				query?.mockRestore();
			}
		});

		it("searches app text and active tools alike on both stores", async () => {
			await insertApp("find-name", { name: "Quokka Mail" });
			await insertApp("find-desc", { description: "Sends QUOKKA reports" });
			await insertApp("find-keywords", {
				keywordsForDiscovery: ["quokka"],
			});
			await insertApp("find-tool");
			await insertApp("find-tool-desc");
			await insertApp("find-removed");
			// A term split across two fields matches neither field.
			await insertApp("find-split", { name: "Quok", description: "ka" });
			const tools = coreTable(db, schemaAppCatalogMcpTools);
			const tool = (
				id: string,
				catalogAppId: string,
				fields: Record<string, unknown>,
			) =>
				db.insert(tools).values({
					id,
					catalogAppId,
					toolName: `tool_${id}`,
					detectedAt: "2026-01-01",
					lastSeenAt: "2026-01-01",
					...fields,
				} as never);
			await tool("t1", "find-tool", { toolName: "find_quokka" });
			await tool("t2", "find-tool-desc", { description: "Lists Quokkas" });
			await tool("t3", "find-removed", {
				description: "quokka",
				removedAt: "2026-01-02",
			});

			// Name, tool name, keyword, description, tool description.
			const expected = [
				"find-name",
				"find-tool",
				"find-keywords",
				"find-desc",
				"find-tool-desc",
			];
			const seen: Array<{ sql: string; params: unknown[] }> = [];
			const query = engine?.query.bind(engine);
			if (engine && query)
				engine.query = ((sql: string, params?: unknown[], options?: never) => {
					seen.push({ sql, params: params ?? [] });
					return query(sql, params, options);
				}) as PGlite["query"];
			try {
				const found = await listCatalogApps(db, { search: " QUOKKA " });
				expect(found.apps.map((app) => app.id)).toEqual(expected);
				expect(found.total).toBe(5);
			} finally {
				if (engine && query) engine.query = query;
			}
			expect(
				await listCatalogApps(db, { search: "quokka", offset: 5 }),
			).toEqual({ apps: [], total: 5 });
			// AI Search candidates join the matches and add to their rank.
			const blended = await listCatalogApps(db, {
				search: "quokka",
				semanticMatches: [
					{ id: "find-tool-desc", score: 1 },
					{ id: "find-split", score: 0.5 },
				],
			});
			expect(blended.apps.map((app) => app.id)).toEqual([
				"find-name",
				"find-tool-desc",
				"find-tool",
				"find-keywords",
				"find-desc",
				"find-split",
			]);

			if (!engine) return;
			// The three trigram indexes must serve the generated expressions;
			// drift between the query and the migration brings back full scans.
			const page = seen.find((entry) => entry.sql.includes("search_total"));
			expect(page, "generated search statement").toBeDefined();
			await engine.exec("SET enable_seqscan = off");
			try {
				const plan = await engine.query<{ "QUERY PLAN": string }>(
					`EXPLAIN ${page!.sql}`,
					page!.params,
				);
				const text = plan.rows.map((row) => row["QUERY PLAN"]).join("\n");
				for (const index of [
					"app_catalog_search_lower_trgm_idx",
					"mcp_tools_name_title_lower_trgm_idx",
					"mcp_tools_description_lower_trgm_idx",
				])
					expect(text).toContain(index);
			} finally {
				await engine.exec("RESET enable_seqscan");
			}
		});
	});
}
