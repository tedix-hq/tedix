import { expect, it } from "vite-plus/test";
import { eq, is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { getPostgresRelations } from "../schema-pg/relations";
import {
	appCatalog as entry,
	apps as app,
	organizations,
} from "../schema-pg/tables/access";
import { appCatalogStoreListings as listing } from "../schema-pg/tables/app-catalog";
import { createMigratedPostgres } from "../test/test-postgres";

it("resolves catalog Core API and cross-domain relations with foreign keys enabled", async () => {
	const fixture = await createMigratedPostgres();
	const { db } = fixture;
	try {
		const catalogTables = (
			Object.values(getPostgresRelations()) as { table: unknown }[]
		)
			.map((relation) => relation.table)
			.filter((value): value is PgTable => is(value, PgTable))
			.map((table) => getTableConfig(table))
			.filter((table) => table.schema === "catalog");
		expect(catalogTables.length).toBeGreaterThan(0);
		for (const table of catalogTables)
			expect(
				(
					await fixture.engine.query(
						"SELECT to_regclass($1) IS NULL AS not_public, to_regclass($2) IS NOT NULL AS in_catalog",
						[`public.${table.name}`, `catalog.${table.name}`],
					)
				).rows,
			).toEqual([{ not_public: true, in_catalog: true }]);
		await db
			.insert(organizations)
			.values({ id: "org", name: "Org", slug: "org" });
		await db.insert(entry).values({
			id: "catalog",
			name: "Example",
			connectorType: "MCP",
			lastSyncedAt: "2026-11-25",
		});
		await db.insert(listing).values({
			id: "listing",
			catalogAppId: "catalog",
			source: "manual",
			sourceAppId: "source",
			lastSyncedAt: "2026-11-25",
		});
		await db.insert(app).values({
			id: "installed",
			organizationId: "org",
			name: "Installed",
			slug: "installed",
			catalogAppId: "catalog",
		});
		expect(
			await db.query.appCatalog.findFirst({
				where: { id: "catalog" },
				columns: { id: true },
				with: {
					storeListings: {
						columns: { id: true },
						with: { catalogApp: { columns: { id: true } } },
					},
					installedApps: { columns: { id: true } },
				},
			}),
		).toEqual({
			id: "catalog",
			storeListings: [{ id: "listing", catalogApp: { id: "catalog" } }],
			installedApps: [{ id: "installed" }],
		});
		expect(
			await db.query.apps.findFirst({
				where: { id: "installed" },
				columns: { id: true },
				with: { catalogApp: { columns: { id: true } } },
			}),
		).toEqual({ id: "installed", catalogApp: { id: "catalog" } });
		await expect(
			db.insert(app).values({
				id: "bad",
				organizationId: "org",
				name: "Bad",
				slug: "bad",
				catalogAppId: "missing",
			}),
		).rejects.toThrow();
		await db.delete(entry).where(eq(entry.id, "catalog"));
		expect(await db.select({ id: listing.id }).from(listing)).toEqual([]);
		expect(
			await db.select({ catalogAppId: app.catalogAppId }).from(app),
		).toEqual([{ catalogAppId: null }]);
	} finally {
		await fixture.close();
	}
}, 30000);
