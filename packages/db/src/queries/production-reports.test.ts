import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { DbClient } from "../client";
import type { AppMetadata } from "../schema/apps";
import type { DbQueryClient } from "../query-client";
import { createMigratedPostgres } from "../test/test-postgres";
import { readLegacyAppMetadataReport } from "./legacy-app-billing-reports";
import { appCatalog, apps, organizations } from "../schema-pg/tables/access";

// A wrong zero here would clear a read path for deletion while stored rows
// still need it.
describe("legacy production reports", () => {
	let db: DbClient;
	let close: () => void | Promise<void>;

	beforeAll(async () => {
		({ db, close } = await createMigratedPostgres());
		await db
			.insert(organizations)
			.values({ id: "org-1", name: "Org 1", slug: "org-1" });
	}, 120_000);

	afterAll(async () => {
		await close?.();
	});

	it("counts legacy app metadata", async () => {
		await db.insert(appCatalog).values({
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
		await db.insert(apps).values([
			app("current", {
				mcpConfig: {
					autoSync: true,
					aggregateApps: [{ slug: "a", appId: "app-a", connectionLabel: "L" }],
				},
			}),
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
		expect(
			await readLegacyAppMetadataReport(db as unknown as DbQueryClient),
		).toEqual({
			apps: 7,
			aggregateEntriesWithoutAppId: 1,
			catalogBaseAppsWithoutAutoSync: 1,
			openApiAppsWithConnectionLabel: 1,
			appsWithConnectionLabel: 2,
			appsWithLabelledAggregateEntries: 1,
		});
	});
});
