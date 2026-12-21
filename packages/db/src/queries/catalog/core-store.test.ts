import { eq } from "drizzle-orm";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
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
import {
	createMigratedStore,
	type MigratedStoreFixture,
} from "../../test/migrated-stores";
import { createMigratedPostgres } from "../../test/test-postgres";
import { listCatalogBrowsePage } from "./browse-page";
import { collectStaleLastSeenIssues } from "./catalog-quality-issues";
import { listCatalogApps } from "./list-apps";
import {
	refreshCatalogShadowedVariants,
	refreshCatalogShadowedVariantsForApps,
} from "./vendor-shadow-refresh";

const fixtureDate = "2026-01-01";

function catalogApp(
	id: string,
	overrides: Partial<typeof schemaAppCatalog.$inferInsert> = {},
) {
	return {
		id,
		name: `Fictional ${id}`,
		connectorType: "MCP",
		developerType: "THIRD_PARTY",
		isDiscoverable: true,
		status: "ENABLED",
		reviewStatus: "RELEASED",
		lastSyncedAt: fixtureDate,
		...overrides,
	} satisfies typeof schemaAppCatalog.$inferInsert;
}

describe.each(["d1", "postgres"] as const)(
	"catalog core store: %s",
	(store) => {
		let fixture: Pick<MigratedStoreFixture, "db" | "close" | "engine">;
		let appCatalog: typeof schemaAppCatalog;
		const query = vi.fn<(sql: string, params: unknown[]) => void>();

		async function seedCatalog(
			...rows: (typeof schemaAppCatalog.$inferInsert)[]
		) {
			// D1 binds column defaults too, so seed one wide catalog row at a time.
			for (const row of rows) await fixture.db.insert(appCatalog).values(row);
		}

		beforeAll(async () => {
			fixture =
				store === "d1"
					? await createMigratedStore("d1")
					: await createMigratedPostgres(query);
			appCatalog = coreTable(fixture.db, schemaAppCatalog);
		});

		beforeEach(async () => {
			await fixture.db.delete(appCatalog);
			query.mockClear();
		});

		afterAll(async () => {
			await fixture?.close();
		});

		it("maintains browse and category totals across inserts, updates and deletes", async () => {
			const { db } = fixture;
			const browseTotals = coreTable(db, schemaAppCatalogBrowseTotals);
			const categoryTotals = coreTable(db, schemaAppCatalogCategoryTotals);
			await seedCatalog(
				catalogApp("visible-a", { category: "FINANCE" }),
				catalogApp("visible-b", { category: "FINANCE", exploreShadowed: true }),
				catalogApp("visible-c", { category: "PRODUCTIVITY" }),
				catalogApp("hidden-dev", { developerType: null }),
				catalogApp("pending", { reviewStatus: "PENDING" }),
			);

			expect(await db.select().from(browseTotals)).toEqual([
				{ id: "public", total: 3, exploreTotal: 2 },
			]);
			expect(
				await db.select().from(categoryTotals).orderBy(categoryTotals.category),
			).toEqual([
				{ category: "FINANCE", total: 2 },
				{ category: "PRODUCTIVITY", total: 1 },
			]);

			await db
				.update(appCatalog)
				.set({ status: "DISABLED" })
				.where(eq(appCatalog.id, "visible-c"));
			await db.delete(appCatalog).where(eq(appCatalog.id, "visible-a"));

			expect(await db.select().from(browseTotals)).toEqual([
				{ id: "public", total: 1, exploreTotal: 0 },
			]);
			expect(
				await db.select().from(categoryTotals).orderBy(categoryTotals.category),
			).toEqual([
				{ category: "FINANCE", total: 1 },
				{ category: "PRODUCTIVITY", total: 0 },
			]);
		});

		it("lists public apps and refreshes shadowed vendor variants on both stores", async () => {
			const { db } = fixture;
			await seedCatalog(
				catalogApp("vendor-run", {
					name: "Vendor Mail",
					website: "https://vendor.example",
					mcpToolCount: 3,
				}),
				catalogApp("vendor-card", {
					name: "Vendor Mail",
					website: "https://vendor.example",
					connectorType: "FIRST_PARTY_ECOSYSTEM",
				}),
				catalogApp("vendor-plain", {
					name: "Vendor Notes",
					website: "https://other.example",
					exploreShadowed: true,
				}),
			);

			await refreshCatalogShadowedVariants(db);
			const { apps, total } = await listCatalogApps(db, {
				hideShadowedVariants: true,
			});
			expect(apps.map((app) => app.id).sort()).toEqual([
				"vendor-plain",
				"vendor-run",
			]);
			expect(total).toBe(2);

			// A scan empties the only stocked sibling. Refreshing the scanned app
			// must unhide the other card without sweeping unrelated vendor groups.
			await db
				.update(appCatalog)
				.set({ mcpToolCount: 0 })
				.where(eq(appCatalog.id, "vendor-run"));
			await db
				.update(appCatalog)
				.set({ exploreShadowed: true })
				.where(eq(appCatalog.id, "vendor-plain"));
			await refreshCatalogShadowedVariantsForApps(db, ["vendor-run"]);
			const { apps: refreshedApps } = await listCatalogApps(db, {
				hideShadowedVariants: true,
			});
			expect(refreshedApps.map((app) => app.id).sort()).toEqual([
				"vendor-card",
				"vendor-run",
			]);
		});

		it("reads the browse page with its primary listing and base app in one round trip", async () => {
			const { db } = fixture;
			await seedCatalog(
				catalogApp("page-app"),
				catalogApp("page-tenant-only"),
				catalogApp("page-hidden", { isDiscoverable: false }),
			);
			await db.insert(coreTable(db, schemaStoreListings)).values([
				{
					id: "page-store",
					catalogAppId: "page-app",
					source: "chatgpt",
					sourceAppId: "store",
					regions: ["US"],
					lastSyncedAt: fixtureDate,
				},
				{
					id: "page-official",
					catalogAppId: "page-app",
					source: "official",
					sourceAppId: "official",
					regions: ["DE"],
					lastSyncedAt: fixtureDate,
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
				catalogAppId: "page-tenant-only",
				sourceAppId: "page-base",
				metadata: { mcpConfig: { autoSync: false } },
			});
			const options = { limit: 2, hideShadowedVariants: true };
			const batch = vi.spyOn(db, "batch");
			query.mockClear();
			try {
				const page = await listCatalogBrowsePage(db, options);
				expect(store === "postgres" ? query : batch).toHaveBeenCalledTimes(1);
				expect(page).toMatchObject({
					total: 2,
					roundTrips: 1,
					apps: [
						{
							id: "page-app",
							primaryListing: {
								source: "official",
								sourceAppId: "official",
								regions: ["DE"],
							},
							baseAppMetadata: { mcpConfig: { autoSync: true } },
						},
						{
							id: "page-tenant-only",
							primaryListing: null,
							baseAppMetadata: null,
						},
					],
				});
				await expect(
					listCatalogBrowsePage(db, { ...options, offset: 2 }),
				).resolves.toEqual({
					apps: [],
					total: 2,
					roundTrips: store === "postgres" ? 2 : 1,
				});
			} finally {
				batch.mockRestore();
			}
		});

		it("searches app text and active tools alike on both stores", async () => {
			const { db, engine } = fixture;
			await seedCatalog(
				catalogApp("find-name", { name: "Quokka Mail" }),
				catalogApp("find-desc", { description: "Sends QUOKKA reports" }),
				catalogApp("find-keywords", { keywordsForDiscovery: ["quokka"] }),
				catalogApp("find-tool"),
				catalogApp("find-tool-desc"),
				catalogApp("find-removed"),
				// A term split across two fields matches neither field.
				catalogApp("find-split", { name: "Quok", description: "ka" }),
			);
			await db.insert(coreTable(db, schemaAppCatalogMcpTools)).values(
				[
					{ catalogAppId: "find-tool", toolName: "find_quokka" },
					{
						catalogAppId: "find-tool-desc",
						toolName: "tool_t2",
						description: "Lists Quokkas",
					},
					{
						catalogAppId: "find-removed",
						toolName: "tool_t3",
						description: "quokka",
						removedAt: "2026-01-02",
					},
				].map((tool) => ({
					id: tool.catalogAppId,
					detectedAt: fixtureDate,
					lastSeenAt: fixtureDate,
					...tool,
				})),
			);

			// Name, tool name, keyword, description, tool description.
			const expected = [
				"find-name",
				"find-tool",
				"find-keywords",
				"find-desc",
				"find-tool-desc",
			];
			query.mockClear();
			const found = await listCatalogApps(db, { search: " QUOKKA " });
			const searchQuery = query.mock.calls[0];
			expect(found.apps.map((app) => app.id)).toEqual(expected);
			expect(found.total).toBe(5);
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
			expect(searchQuery, "generated search statement").toBeDefined();
			const [sql, params] = searchQuery!;
			await engine.exec("SET enable_seqscan = off");
			try {
				const plan = await engine.query<{ "QUERY PLAN": string }>(
					`EXPLAIN ${sql}`,
					params,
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

		if (store === "postgres") {
			it("counts stale catalog rows the same in UTC and America/New_York", async () => {
				const { db, engine } = fixture;
				const catalogAppId = "stale-time-zone";
				const detectedAt = new Date().toISOString();
				await db
					.insert(appCatalog)
					.values(catalogApp(catalogAppId, { lastSyncedAt: detectedAt }));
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
				try {
					await engine!.exec("SET TIME ZONE 'UTC'");
					const utcIssues = await collectStaleLastSeenIssues(db, options);
					expect(utcIssues.map(({ count }) => count)).toEqual([1]);

					await engine!.exec("SET TIME ZONE 'America/New_York'");
					expect(await collectStaleLastSeenIssues(db, options)).toEqual(
						utcIssues,
					);
				} finally {
					await engine!.exec("RESET TIME ZONE");
				}
			});
		}
	},
);
