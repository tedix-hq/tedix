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
import { appCatalog, apps, organizations } from "../../schema-pg/tables/access";
import {
	appCatalogBrowseTotals,
	appCatalogCategoryTotals,
	appCatalogMcpTools,
	appCatalogStoreListings,
} from "../../schema-pg/tables/app-catalog";
import { createMigratedPostgres } from "../../test/test-postgres";
import { listCatalogBrowsePage } from "./browse-page";
import { mergeRichContent } from "./catalog-content";
import { collectStaleLastSeenIssues } from "./catalog-quality-issues";
import { listCatalogApps } from "./list-apps";
import {
	refreshCatalogShadowedVariants,
	refreshCatalogShadowedVariantsForApps,
} from "./vendor-shadow-refresh";

const fixtureDate = "2026-01-01";

function catalogApp(
	id: string,
	overrides: Partial<typeof appCatalog.$inferInsert> = {},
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
	} satisfies typeof appCatalog.$inferInsert;
}

describe("catalog core store", () => {
	let fixture: Awaited<ReturnType<typeof createMigratedPostgres>>;
	const query = vi.fn<(sql: string, params: unknown[]) => void>();

	async function seedCatalog(...rows: (typeof appCatalog.$inferInsert)[]) {
		for (const row of rows) await fixture.db.insert(appCatalog).values(row);
	}

	beforeAll(async () => {
		fixture = await createMigratedPostgres(query);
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
		const browseTotals = appCatalogBrowseTotals;
		const categoryTotals = appCatalogCategoryTotals;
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

	it("lists public apps and refreshes shadowed vendor variants", async () => {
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

	it("puts an app teams can add ahead of partial matches and its own duplicates", async () => {
		const { db } = fixture;
		await seedCatalog(
			catalogApp("suite", {
				name: "Tracker Suite",
				website: "https://suite.example",
				keywordsForDiscovery: ["Tickets"],
				baseUrl: "https://suite.example/mcp",
			}),
			catalogApp("helper", { name: "Tickets Helper", mcpToolCount: 9 }),
			catalogApp("exact", { name: "Tickets" }),
			// Same vendor as the suite, with tools but no prepared base app.
			catalogApp("suite-copy", {
				name: "Tracker Suite",
				website: "https://suite.example",
				baseUrl: "https://copy.example/mcp",
				mcpToolCount: 12,
			}),
		);
		await db
			.insert(organizations)
			.values({ id: "suite-fleet", name: "Fleet", slug: "suite-fleet" });
		await db.insert(apps).values({
			id: "suite-base",
			organizationId: "suite-fleet",
			name: "Suite",
			slug: "suite-base",
			catalogAppId: "suite",
		});
		await refreshCatalogShadowedVariantsForApps(db, ["suite", "suite-copy"]);

		const ids = async (options: Parameters<typeof listCatalogApps>[1]) =>
			(await listCatalogApps(db, options)).apps.map((app) => app.id);
		await expect(
			ids({ search: "tickets", hideShadowedVariants: true }),
		).resolves.toEqual(["exact", "suite", "helper"]);
		await expect(
			ids({ search: "tracker", hideShadowedVariants: true }),
		).resolves.toEqual(["suite"]);
		await expect(
			ids({ search: "tracker", hideShadowedVariants: true, includeAll: true }),
		).resolves.toEqual(["suite"]);
	});

	it("keeps operator text when a feed updates the listing", () => {
		expect(
			mergeRichContent(
				{ operatorDescription: "Ours", unavailableReason: "Not yet" },
				{ serverLabel: "feed", operatorDescription: "Theirs" },
			),
		).toMatchObject({
			serverLabel: "feed",
			operatorDescription: "Ours",
			unavailableReason: "Not yet",
		});
	});

	it("reads the browse page with its primary listing and base app in one round trip", async () => {
		const { db } = fixture;
		await seedCatalog(
			catalogApp("page-app", {
				authTypes: ["NONE"],
				baseUrl: "https://page.example/mcp",
			}),
			catalogApp("page-tenant-only", { authTypes: ["NONE"] }),
			catalogApp("page-hidden", { isDiscoverable: false }),
		);
		await db.insert(appCatalogStoreListings).values([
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
		await db.insert(organizations).values([
			{ id: "page-fleet", name: "Page Fleet", slug: "page-fleet" },
			{ id: "page-tenant", name: "Page Tenant", slug: "page-tenant" },
		]);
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
		query.mockClear();
		const page = await listCatalogBrowsePage(db, options);
		expect(query).toHaveBeenCalledTimes(1);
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
			roundTrips: 2,
		});
		// Only a prepared base app makes a listing addable; a tenant's copy does not.
		const ready = await listCatalogBrowsePage(db, {
			...options,
			installable: true,
		});
		expect(ready).toMatchObject({ total: 1, apps: [{ id: "page-app" }] });
		const noSignIn = { ...options, noSignIn: true };
		expect(await listCatalogBrowsePage(db, noSignIn)).toMatchObject({
			total: 1,
			apps: [{ id: "page-app" }],
		});
		await db
			.update(appCatalog)
			.set({ authTypes: ["NONE", "OAUTH"] })
			.where(eq(appCatalog.id, "page-app"));
		expect(await listCatalogBrowsePage(db, noSignIn)).toMatchObject({
			total: 0,
			apps: [],
		});
	});

	it("searches app text and active tools alike", async () => {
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
		await db.insert(appCatalogMcpTools).values(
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
		expect(await listCatalogApps(db, { search: "quokka", offset: 5 })).toEqual({
			apps: [],
			total: 5,
		});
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

	it("counts stale catalog rows the same in UTC and America/New_York", async () => {
		const { db, engine } = fixture;
		const catalogAppId = "stale-time-zone";
		const detectedAt = new Date().toISOString();
		await db
			.insert(appCatalog)
			.values(catalogApp(catalogAppId, { lastSyncedAt: detectedAt }));
		const minuteMs = 60_000;
		const cutoff = Date.parse(detectedAt) - 24 * 60 * minuteMs;
		await db.insert(appCatalogMcpTools).values(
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
			await engine.exec("SET TIME ZONE 'UTC'");
			const utcIssues = await collectStaleLastSeenIssues(db, options);
			expect(utcIssues.map(({ count }) => count)).toEqual([1]);

			await engine.exec("SET TIME ZONE 'America/New_York'");
			expect(await collectStaleLastSeenIssues(db, options)).toEqual(utcIssues);
		} finally {
			await engine.exec("RESET TIME ZONE");
		}
	});
});
