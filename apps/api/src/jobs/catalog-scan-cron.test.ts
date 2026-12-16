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
});
