import { describe, expect, it, vi } from "vite-plus/test";

const apps = Array.from({ length: 60 }, (_, index) => ({
	id: `app-${String(index).padStart(2, "0")}`,
	slug: `slug-${index}`,
}));
const list = vi.hoisted(() => vi.fn());
vi.mock("@tedix/db/core-store/scope", () => ({ coreDb: () => ({}) }));
vi.mock("@tedix/db/queries/apps", () => ({ listApiSyncApps: list }));
vi.mock("../lib/catalog-sync-source", () => ({
	loadCatalogMaintenancePolicy: async () => ({ frequentProviderSlugs: [] }),
}));
import { runMcpScan } from "./catalog-scan-cron";
import { PlatformCronPathError } from "./platform-cron-receipts";

describe("runMcpScan OpenAPI sync", () => {
	it("queues a workflow for every sync-enabled app across pages", async () => {
		list.mockImplementation(
			async (_db: unknown, options: { limit: number; offset: number }) =>
				apps.slice(options.offset, options.offset + options.limit),
		);
		const sync = vi.fn(async ({ id }: { id: string }) => ({ id }));
		const env = {
			MCP_SCAN_WORKFLOW: { create: async () => ({ id: "scan" }) },
			CATALOG_DRIFT_WORKFLOW: { create: async () => ({ id: "drift" }) },
			OPENAPI_SYNC_WORKFLOW: { create: sync },
		} as unknown as CloudflareEnv;

		await runMcpScan(env, "run");

		expect(sync).toHaveBeenCalledTimes(60);
		expect(new Set(sync.mock.calls.map(([input]) => input.id)).size).toBe(60);
		expect(sync.mock.calls.map(([input]) => input.params.appId)).toEqual(
			apps.map((app) => app.id),
		);
	});

	it("raises a path error with counts but keeps queueing after failures", async () => {
		list.mockImplementation(
			async (_db: unknown, options: { limit: number; offset: number }) =>
				apps.slice(options.offset, options.offset + options.limit),
		);
		const sync = vi.fn(async ({ id }: { id: string }) => {
			if (id === "openapi-sync-slug-3-run") throw new Error("create failed");
			return { id };
		});
		const env = {
			MCP_SCAN_WORKFLOW: { create: async () => ({ id: "scan" }) },
			CATALOG_DRIFT_WORKFLOW: {
				create: async () => {
					throw new Error("drift failed");
				},
			},
			OPENAPI_SYNC_WORKFLOW: { create: sync },
		} as unknown as CloudflareEnv;

		const error = await runMcpScan(env, "run").catch((caught) => caught);

		expect(error).toBeInstanceOf(PlatformCronPathError);
		expect(error.errors).toHaveLength(2);
		expect(error.counts).toEqual({
			workflowsDispatched: 1,
			driftQueueFailed: 1,
			openApiSyncQueued: 59,
			openApiSyncFailed: 1,
		});
		expect(sync).toHaveBeenCalledTimes(60);
	});
});
