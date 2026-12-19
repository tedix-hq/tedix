/**
 * Installability derivation — the `service_connector` (brokered) state.
 *
 * Store-brokered connectors (e.g. GitHub's ChatGPT SERVICE connector) publish
 * no public MCP endpoint and must surface as a distinct, non-installable state
 * rather than a generic listing.
 */

import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { coreTable } from "@tedix/db/core-store/client";
import { catalogRunnableSql } from "@tedix/db/queries/catalog/vendor-variant-sql";
import { apps } from "@tedix/db/schema/apps";
import { appCatalog } from "@tedix/db/schema/catalog";
import { organizations } from "@tedix/db/schema/organizations";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { calculateCatalogInstallability } from "./catalog/catalog-installability";
import { installTenantMcpAppProcedure } from "./catalog/tenant-install";

const endpoint = "https://mcp.example.test/mcp";

describe("catalog installability", () => {
	it("reports failed install prerequisites for a listing or a missing base app", async () => {
		const { db, close } = await createMigratedPostgres();
		onTestFinished(close);
		const organizationId = "fixture-org";
		await db.insert(organizations).values({
			id: organizationId,
			name: "Fixture",
			slug: "fixture",
		});
		await db.insert(apps).values({
			id: "fixture-aggregator",
			name: "Aggregator",
			slug: "fixture-unified",
			organizationId,
		});
		const catalogDefaults = {
			status: "ENABLED" as const,
			baseUrl: endpoint,
			lastSyncedAt: "2026-01-01T00:00:00Z",
		};
		await db.insert(coreTable(db, appCatalog)).values([
			{
				...catalogDefaults,
				id: "listing",
				slug: "listing",
				name: "Directory listing",
				connectorType: "FIRST_PARTY_ECOSYSTEM",
			},
			{
				...catalogDefaults,
				id: "missing-base",
				slug: "missing-base",
				name: "MCP app",
				connectorType: "MCP",
			},
		]);
		const install = createRouterClient(installTenantMcpAppProcedure, {
			context: {
				db,
				env: { ENVIRONMENT: "test" },
				organizationId,
				headers: new Headers({
					"X-Service-Binding": "true",
					"X-Tedix-Tedi-Scopes": "apps:write",
				}),
			} as BaseContext,
		});

		await expect(
			install({
				catalogAppSlug: "listing",
				targetAggregatorSlug: "fixture-unified",
				dryRun: false,
			}),
		).rejects.toMatchObject({
			code: "PRECONDITION_FAILED",
			message: expect.stringContaining("first-party directory listing"),
		});
		await expect(
			install({
				catalogAppSlug: "missing-base",
				targetAggregatorSlug: "fixture-unified",
				dryRun: false,
			}),
		).rejects.toMatchObject({
			code: "PRECONDITION_FAILED",
			message: expect.stringContaining("materialize its shared base app"),
		});
	});

	it.each(["d1", "postgres"] as const)(
		"keeps API installability aligned with %s SQL runnability",
		async (dialect) => {
			const postgres =
				dialect === "postgres" ? await createMigratedPostgres() : undefined;
			const sqlite =
				dialect === "d1" ? new DatabaseSync(":memory:") : undefined;
			onTestFinished(async () => {
				sqlite?.close();
				await postgres?.close();
			});
			sqlite?.exec(schemaDdl(appCatalog));
			const db = postgres?.db ?? createDbClient(createD1Facade(sqlite!));
			const catalog = coreTable(db, appCatalog);
			const samples = [
				[{ connectorType: "MCP" }, "needs_mcp_endpoint"],
				[{ connectorType: "MCP", baseUrl: endpoint }, "needs_base_app"],
				[
					{ connectorType: "MCP", mcpEndpointNormalized: endpoint },
					"needs_base_app",
				],
				[{ connectorType: "SERVICE" }, "service_connector"],
				[{ connectorType: "SERVICE", baseUrl: endpoint }, "listing_only"],
				[{ connectorType: "SERVICE", mcpToolCount: 1 }, "needs_base_app"],
				[{ connectorType: "NATIVE", mcpResourceCount: 1 }, "needs_base_app"],
				[{ connectorType: "NATIVE", mcpPromptCount: 1 }, "needs_base_app"],
				[
					{
						connectorType: "FIRST_PARTY_ECOSYSTEM",
						baseUrl: endpoint,
						mcpToolCount: 1,
					},
					"listing_only",
				],
			] as const;
			const entries = samples.map(([sample], index) => ({
				...sample,
				id: String(index),
				name: "Vendor",
				status: "ENABLED" as const,
				lastSyncedAt: "2026-01-01T00:00:00Z",
			}));
			for (const entry of entries) await db.insert(catalog).values(entry);
			const rows = await db
				.select({
					id: catalog.id,
					runnable: catalogRunnableSql(catalog).as("runnable"),
				})
				.from(catalog)
				.orderBy(catalog.id);

			expect(
				entries.map((entry) => calculateCatalogInstallability(entry).state),
			).toEqual(samples.map(([, state]) => state));
			expect(rows.map((row) => Boolean(row.runnable))).toEqual(
				samples.map(([, state]) => state === "needs_base_app"),
			);
		},
	);

	it("still reports a real MCP app with a prepared base app as installable", () => {
		const result = calculateCatalogInstallability(
			{
				status: "ENABLED",
				connectorType: "MCP",
				baseUrl: endpoint,
				mcpEndpointNormalized: endpoint,
				mcpToolCount: 44,
			},
			{ metadata: {} } as never,
		);
		expect(result.installable).toBe(true);
		expect(result.state).toBe("installable");
	});
});
