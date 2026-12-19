import { DatabaseSync } from "node:sqlite";
import { asc } from "drizzle-orm";
import { expect, it, onTestFinished } from "vite-plus/test";
import { createDbClient, type DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import {
	appCatalog as schemaAppCatalog,
	appCatalogStoreListings as schemaStoreListings,
} from "../../schema/catalog";
import { createD1Facade } from "../../test/d1-facade";
import { schemaDdl } from "../../test/schema-ddl";
import {
	createMigratedPostgres,
	type PostgresTestEngine,
} from "../../test/test-postgres";
import {
	autoDelistStaleCatalogAppsWithStats,
	autoHideUnhealthyCatalogApps,
	getStaleUnhealthyAppCount,
	listEnabledCatalogAppsForVectorSync,
} from "./scheduled-maintenance";
import { markCatalogListingsSeen } from "./store-listings";

const STALE = "2000-01-01T00:00:00.000Z";

type CatalogApp = typeof schemaAppCatalog.$inferInsert;

async function realDb(
	apps: CatalogApp[],
	store: "d1" | "postgres" = "postgres",
) {
	let db: DbClient;
	let engine: PostgresTestEngine | undefined;
	if (store === "d1") {
		const sqlite = new DatabaseSync(":memory:");
		onTestFinished(() => sqlite.close());
		sqlite.exec(schemaDdl(schemaAppCatalog, schemaStoreListings));
		db = createDbClient(createD1Facade(sqlite));
	} else {
		const fixture = await createMigratedPostgres();
		onTestFinished(fixture.close);
		db = fixture.db;
		engine = fixture.engine;
	}
	const appCatalog = coreTable(db, schemaAppCatalog);
	const appCatalogStoreListings = coreTable(db, schemaStoreListings);
	for (const app of apps) await db.insert(appCatalog).values(app);
	return { db, engine: engine!, appCatalog, appCatalogStoreListings };
}

function catalogApp(id: string, overrides?: Partial<CatalogApp>): CatalogApp {
	return {
		id,
		name: id,
		connectorType: "MCP",
		lastSyncedAt: STALE,
		...overrides,
	};
}

it("counts and hides only discoverable unhealthy apps with an old health check", async () => {
	const oldCheck = { lastCheckedAt: STALE };
	const { db, engine } = await realDb([
		catalogApp("old", { healthStatus: "unhealthy", healthData: oldCheck }),
		catalogApp("fresh", {
			healthStatus: "unhealthy",
			healthData: { lastCheckedAt: new Date().toISOString() },
		}),
		catalogApp("healthy", { healthStatus: "healthy", healthData: oldCheck }),
		catalogApp("hidden", {
			healthStatus: "unhealthy",
			healthData: oldCheck,
			isDiscoverable: false,
		}),
		catalogApp("unknown", { healthStatus: "unhealthy" }),
	]);

	expect(await getStaleUnhealthyAppCount(db, 14)).toBe(1);
	expect(await autoHideUnhealthyCatalogApps(db, 30)).toBe(1);
	expect(
		(
			await engine.query(
				"SELECT id FROM catalog.app_catalog WHERE is_discoverable ORDER BY id",
			)
		).rows,
	).toEqual([{ id: "fresh" }, { id: "healthy" }, { id: "unknown" }]);
});

it("pages enabled vector-sync apps by ID even when an earlier app is disabled", async () => {
	const { db, engine } = await realDb([
		catalogApp("c"),
		catalogApp("a"),
		catalogApp("b"),
		catalogApp("disabled", { status: "DISABLED" }),
	]);

	const first = await listEnabledCatalogAppsForVectorSync(db, { limit: 2 });
	expect(first.map((app) => app.id)).toEqual(["a", "b"]);

	await engine.exec(
		"UPDATE catalog.app_catalog SET status = 'DISABLED' WHERE id = 'a'",
	);
	const next = await listEnabledCatalogAppsForVectorSync(db, {
		limit: 2,
		afterId: first.at(-1)?.id,
	});
	expect(next.map((app) => app.id)).toEqual(["c"]);
});

it("includes vector-sync apps written at the cutoff and excludes older writes", async () => {
	const cutoff = "2026-11-18 02:00:00";
	const { db } = await realDb([
		catalogApp("old", { updatedAt: "2026-11-17 02:00:00" }),
		catalogApp("new", { updatedAt: cutoff }),
	]);

	const changed = await listEnabledCatalogAppsForVectorSync(db, {
		limit: 10,
		updatedSince: cutoff,
	});
	expect(changed.map((app) => app.id)).toEqual(["new"]);
});

// The D1 leg keeps the 100-bound-variable limit covered; the facade rejects more.
it.each(["d1", "postgres"] as const)(
	"refreshes only matching listings and apps above the D1 bind limit without changing updatedAt (%s)",
	async (store) => {
		const updatedAt = "2026-11-01 00:00:00";
		const { db, appCatalog, appCatalogStoreListings } = await realDb(
			[
				catalogApp("seen-app", { updatedAt }),
				catalogApp("other-app", { updatedAt }),
			],
			store,
		);
		const sourceAppIds = Array.from(
			{ length: 101 },
			(_, index) => `id-${100 + index}`,
		);
		const listing = (
			id: string,
			catalogAppId: string,
			source: "chatgpt" | "claude",
			sourceAppId: string,
		) => ({ id, catalogAppId, source, sourceAppId, lastSyncedAt: STALE });
		for (const id of sourceAppIds)
			await db
				.insert(appCatalogStoreListings)
				.values(listing(id, "seen-app", "chatgpt", id));
		await db
			.insert(appCatalogStoreListings)
			.values([
				listing("unseen", "other-app", "chatgpt", "unseen"),
				listing("wrong-store", "other-app", "claude", "id-100"),
			]);

		const seenAt = "2026-11-18T02:00:00.000Z";
		await markCatalogListingsSeen(
			db,
			sourceAppIds.map((sourceAppId) => ({ source: "chatgpt", sourceAppId })),
			seenAt,
		);

		expect(
			await db
				.select({
					id: appCatalogStoreListings.id,
					seen: appCatalogStoreListings.lastSyncedAt,
				})
				.from(appCatalogStoreListings)
				.orderBy(asc(appCatalogStoreListings.id)),
		).toEqual([
			...sourceAppIds.map((id) => ({ id, seen: seenAt })),
			{ id: "unseen", seen: STALE },
			{ id: "wrong-store", seen: STALE },
		]);
		expect(
			await db
				.select({
					id: appCatalog.id,
					seen: appCatalog.lastSyncedAt,
					updated: appCatalog.updatedAt,
				})
				.from(appCatalog)
				.orderBy(asc(appCatalog.id)),
		).toEqual([
			{ id: "other-app", seen: STALE, updated: updatedAt },
			{ id: "seen-app", seen: seenAt, updated: updatedAt },
		]);
	},
);

it("delists stale enabled apps while honoring manual and auth protections unless disabled", async () => {
	const fresh = new Date().toISOString();
	const { db, engine, appCatalogStoreListings } = await realDb([
		catalogApp("manual-stale"),
		catalogApp("auth-stale", { healthStatus: "requires_auth" }),
		catalogApp("oauth-stale", { authTypes: ["OAUTH"] }),
		catalogApp("oauth-with-credential", {
			authTypes: ["OAUTH"],
			scanConnectionId: "conn-1",
		}),
		catalogApp("none-stale", { authTypes: ["NONE"] }),
		catalogApp("unknown-health", { healthStatus: null }),
		catalogApp("fresh-none", { lastSyncedAt: fresh }),
		catalogApp("fresh-manual", { lastSyncedAt: fresh }),
	]);
	await db.insert(appCatalogStoreListings).values(
		["manual-stale", "fresh-manual"].map((id) => ({
			id: `listing-${id}`,
			catalogAppId: id,
			source: "manual" as const,
			sourceAppId: id,
			lastSyncedAt: STALE,
		})),
	);
	const withStatus = async (status: string) =>
		(
			await engine.query(
				"SELECT id FROM catalog.app_catalog WHERE status = $1 ORDER BY id",
				[status],
			)
		).rows;

	expect(await autoDelistStaleCatalogAppsWithStats(db, 21)).toEqual({
		delisted: 3,
		skippedProtected: 3,
	});
	expect(await withStatus("DELISTED")).toEqual([
		{ id: "none-stale" },
		{ id: "oauth-with-credential" },
		{ id: "unknown-health" },
	]);

	expect(
		await autoDelistStaleCatalogAppsWithStats(db, 21, {
			keepManual: false,
			keepAuthGated: false,
		}),
	).toEqual({ delisted: 3, skippedProtected: 0 });
	expect(await withStatus("ENABLED")).toEqual([
		{ id: "fresh-manual" },
		{ id: "fresh-none" },
	]);
});
