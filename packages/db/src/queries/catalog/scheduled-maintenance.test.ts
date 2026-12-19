import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vite-plus/test";
import { createDbClient } from "../../client";
import { appCatalog, appCatalogStoreListings } from "../../schema/catalog";
import { createD1Facade } from "../../test/d1-facade";
import { schemaDdl } from "../../test/schema-ddl";
import {
	autoDelistStaleCatalogAppsWithStats,
	autoHideUnhealthyCatalogApps,
	getStaleUnhealthyAppCount,
	listEnabledCatalogAppsForVectorSync,
} from "./scheduled-maintenance";
import { markCatalogListingsSeen } from "./store-listings";

const STALE = "2000-01-01T00:00:00.000Z";

async function realDb(apps: (typeof appCatalog.$inferInsert)[]) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(schemaDdl(appCatalog, appCatalogStoreListings));
	const db = createDbClient(createD1Facade(sqlite));
	for (const app of apps) await db.insert(appCatalog).values(app);
	return { db, sqlite };
}

function catalogApp(
	id: string,
	overrides?: Partial<typeof appCatalog.$inferInsert>,
): typeof appCatalog.$inferInsert {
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
	const { db, sqlite } = await realDb([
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
		sqlite
			.prepare(
				"SELECT id FROM app_catalog WHERE is_discoverable = 1 ORDER BY id",
			)
			.all(),
	).toEqual([{ id: "fresh" }, { id: "healthy" }, { id: "unknown" }]);
});

it("pages enabled vector-sync apps by ID even when an earlier app is disabled", async () => {
	const { db, sqlite } = await realDb([
		catalogApp("c"),
		catalogApp("a"),
		catalogApp("b"),
		catalogApp("disabled", { status: "DISABLED" }),
	]);

	const first = await listEnabledCatalogAppsForVectorSync(db, { limit: 2 });
	expect(first.map((app) => app.id)).toEqual(["a", "b"]);

	sqlite
		.prepare("UPDATE app_catalog SET status = 'DISABLED' WHERE id = 'a'")
		.run();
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

it("refreshes only matching listings and apps above the D1 bind limit without changing updatedAt", async () => {
	const updatedAt = "2026-11-01 00:00:00";
	const { db, sqlite } = await realDb([
		catalogApp("seen-app", { updatedAt }),
		catalogApp("other-app", { updatedAt }),
	]);
	const insertListing = sqlite.prepare(
		`INSERT INTO app_catalog_store_listings
			(id, catalog_app_id, source, source_app_id, last_synced_at)
		VALUES (?, ?, ?, ?, ?)`,
	);
	// The D1 facade rejects more than 100 bound variables per statement.
	const sourceAppIds = Array.from(
		{ length: 101 },
		(_, index) => `id-${100 + index}`,
	);
	for (const id of sourceAppIds)
		insertListing.run(id, "seen-app", "chatgpt", id, STALE);
	insertListing.run("unseen", "other-app", "chatgpt", "unseen", STALE);
	insertListing.run("wrong-store", "other-app", "claude", "id-100", STALE);

	const seenAt = "2026-11-18T02:00:00.000Z";
	await markCatalogListingsSeen(
		db,
		sourceAppIds.map((sourceAppId) => ({ source: "chatgpt", sourceAppId })),
		seenAt,
	);

	expect(
		sqlite
			.prepare(
				"SELECT id, last_synced_at AS seen FROM app_catalog_store_listings ORDER BY id",
			)
			.all(),
	).toEqual([
		...sourceAppIds.map((id) => ({ id, seen: seenAt })),
		{ id: "unseen", seen: STALE },
		{ id: "wrong-store", seen: STALE },
	]);
	expect(
		sqlite
			.prepare(
				"SELECT id, last_synced_at AS seen, updated_at AS updated FROM app_catalog ORDER BY id",
			)
			.all(),
	).toEqual([
		{ id: "other-app", seen: STALE, updated: updatedAt },
		{ id: "seen-app", seen: seenAt, updated: updatedAt },
	]);
});

it("delists stale enabled apps while honoring manual and auth protections unless disabled", async () => {
	const fresh = new Date().toISOString();
	const { db, sqlite } = await realDb([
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
	const delisted = sqlite.prepare(
		"SELECT id FROM app_catalog WHERE status = 'DELISTED' ORDER BY id",
	);

	expect(await autoDelistStaleCatalogAppsWithStats(db, 21)).toEqual({
		delisted: 3,
		skippedProtected: 3,
	});
	expect(delisted.all()).toEqual([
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
	expect(
		sqlite
			.prepare(
				"SELECT id FROM app_catalog WHERE status = 'ENABLED' ORDER BY id",
			)
			.all(),
	).toEqual([{ id: "fresh-manual" }, { id: "fresh-none" }]);
});
