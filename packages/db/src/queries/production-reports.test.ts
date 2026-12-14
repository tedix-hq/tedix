import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { apps } from "../schema/apps";
import { appCatalog, appCatalogSyncLogs } from "../schema/catalog";
import { organizations } from "../schema/organizations";
import type { AppMetadata } from "../schema/apps";
import type { DbQueryClient } from "../query-client";
import { createMigratedStore } from "../test/migrated-stores";
import { readLegacyAppMetadataReport } from "./production-reports";

// A wrong zero here would clear a read path for deletion while stored rows
// still need it, so each count is checked on both stores.
describe.each(["d1", "postgres"] as const)(
	"legacy app metadata report (%s)",
	(store) => {
		let db: DbClient;
		let close: () => void | Promise<void>;

		beforeAll(async () => {
			({ db, close } = await createMigratedStore(store));
			await db
				.insert(coreTable(db, organizations))
				.values({ id: "org-1", name: "Org 1", slug: "org-1" });
			await db.insert(coreTable(db, appCatalog)).values({
				id: "catalog-1",
				name: "Catalog",
				connectorType: "MCP",
				lastSyncedAt: "2026-01-01T00:00:00Z",
			});
			const app = (slug: string, metadata: unknown, extra = {}) => ({
				id: `app-${slug}`,
				organizationId: "org-1",
				name: slug,
				slug,
				metadata: metadata as AppMetadata,
				...extra,
			});
			await db.insert(coreTable(db, apps)).values([
				app("current", {
					mcpConfig: {
						autoSync: true,
						aggregateApps: [{ slug: "a", appId: "app-a" }],
					},
				}),
				app("string", JSON.stringify({ mcpConfig: {} })),
				app("scope-sync", {
					mcpConfig: { scopeSync: { syncMethod: "POST" } },
				}),
				app("blog", { blogConfig: { language: "de" } }),
				app("slug-only", {
					mcpConfig: { inactiveAggregateApps: [{ slug: "b" }] },
				}),
				app("base", { mcpConfig: {} }, { catalogAppId: "catalog-1" }),
				app(
					"base-current",
					{ mcpConfig: { autoSync: false } },
					{ catalogAppId: "catalog-1" },
				),
				app("openapi", {
					mcpConfig: { openApiSync: { specUrl: "x" }, connectionLabel: "L" },
				}),
				app("site", { mcpConfig: { connectionLabel: "L" } }),
				app("empty", null),
			]);
			const log = (id: string, source: string | null, details: unknown) => ({
				id,
				syncType: "full",
				source: source as never,
				startedAt: "2026-01-01T00:00:00Z",
				details: details as Record<string, never>,
			});
			await db.insert(coreTable(db, appCatalogSyncLogs)).values([
				log("log-legacy", null, { filesProcessed: ["smithery-live"] }),
				log("log-labelled", null, {
					source: "smithery",
					filesProcessed: ["smithery-live"],
				}),
				log("log-source", "smithery", { filesProcessed: ["x-live"] }),
				log("log-plain", null, { filesProcessed: ["smithery.json"] }),
			]);
		}, 120_000);

		afterAll(async () => {
			await close?.();
		});

		it("counts each legacy shape once", async () => {
			expect(
				await readLegacyAppMetadataReport(db as unknown as DbQueryClient),
			).toEqual({
				apps: 10,
				metadataNotJson: 0,
				metadataJsonString: 1,
				scopeSyncLegacyKeys: 1,
				blogConfigLanguage: 1,
				aggregateEntriesWithoutAppId: 1,
				catalogBaseAppsWithoutAutoSync: 1,
				openApiAppsWithConnectionLabel: 1,
				appsWithConnectionLabel: 2,
				syncLogsWithLiveFileMarker: 1,
			});
		});
	},
);
