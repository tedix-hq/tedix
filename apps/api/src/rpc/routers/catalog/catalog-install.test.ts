import { createRouterClient } from "@orpc/server";
import {
	getCatalogAppById,
	getCatalogAppBySlug,
} from "@tedix/db/queries/catalog/get-app";
import type { CatalogApp } from "@tedix/db/schema/catalog";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import { installTenantMcpAppsProcedure } from "./tenant-install";

vi.mock("@tedix/db/queries/catalog/get-app", async (load) => ({
	...(await load<typeof import("@tedix/db/queries/catalog/get-app")>()),
	getCatalogAppById: vi.fn(),
	getCatalogAppBySlug: vi.fn(),
}));

it("hides database errors and keeps intentional blockers in the same install batch", async () => {
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	onTestFinished(() => log.mockRestore());
	vi.mocked(getCatalogAppBySlug)
		.mockResolvedValueOnce({
			id: "00000000-0000-4000-8000-000000000001",
			slug: "database-error",
			name: "Database error",
		} as CatalogApp)
		.mockResolvedValueOnce({
			id: "00000000-0000-4000-8000-000000000002",
			slug: "removed-app",
			name: "Removed app",
		} as CatalogApp);
	vi.mocked(getCatalogAppById)
		.mockRejectedValueOnce(
			new Error("Failed query: SELECT * FROM app_catalog", {
				cause: new Error("D1_ERROR: internal storage detail"),
			}),
		)
		.mockResolvedValueOnce(null);
	const install = createRouterClient(installTenantMcpAppsProcedure, {
		context: {
			authType: "apikey",
			apiKey: { scopes: ["apps:write"] },
			organizationId: "org-test",
			env: { ENVIRONMENT: "test" },
			headers: new Headers(),
		} as BaseContext,
	});

	const result = await install({
		catalogAppQueries: ["database-error", "removed-app"],
		targetAggregatorSlug: "test-aggregator",
		dryRun: false,
	});

	expect(result.results).toMatchObject([
		{
			query: "database-error",
			status: "blocked",
			reason: "This catalog app could not be installed.",
		},
		{
			query: "removed-app",
			status: "blocked",
			reason: "Catalog app not found",
		},
	]);
	expect(log.mock.calls).toEqual([
		[
			"[catalog] Tenant MCP app installation failed",
			{ exception: { type: "Error", cause: { type: "Error" } } },
		],
	]);
});
