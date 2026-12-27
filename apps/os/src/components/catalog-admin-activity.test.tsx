import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { CatalogAdminActivity } from "./catalog-admin-activity";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const catalog = vi.hoisted(() => ({
	getRecentChanges: vi.fn(),
	getSyncLogs: vi.fn(),
}));

vi.mock("@/lib/api", () => ({ osApi: { catalog } }));

vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({
		data: { authority: { permissions: ["platform:admin"] } },
	}),
}));

it("loads each activity list independently and renders readable labels after Retry", async () => {
	const changes = Promise.withResolvers<never>();
	const runs = Promise.withResolvers<never>();
	catalog.getRecentChanges
		.mockReturnValueOnce(changes.promise)
		.mockResolvedValue({
			changes: [
				{
					id: "change-1",
					catalogAppId: "sample-app",
					changeType: "version_bump",
					detectedAt: "2026-01-01T00:00:00Z",
				},
			],
			total: 1,
		});
	catalog.getSyncLogs.mockReturnValueOnce(runs.promise).mockResolvedValue({
		logs: [
			{
				id: "run-1",
				syncType: "app_update",
				source: "app_catalog",
				startedAt: "2026-01-01T00:00:00Z",
				status: "partially_completed",
			},
		],
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	const root = createRoot(host);
	const settle = () => act(() => new Promise((resolve) => setTimeout(resolve)));

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<CatalogAdminActivity />
				</QueryClientProvider>,
			);
		});
		const recentChanges = host.querySelector(
			'[aria-labelledby="catalog-recent-changes-heading"]',
		)!;
		const syncRuns = host.querySelector(
			'[aria-labelledby="catalog-sync-runs-heading"]',
		)!;
		for (const list of [recentChanges, syncRuns]) {
			expect(list.getAttribute("aria-busy")).toBe("true");
			expect(list.querySelector('[data-slot="skeleton"]')).not.toBeNull();
		}

		await act(async () => changes.reject(new Error("Network down")));
		await settle();
		expect(recentChanges.textContent).toContain(
			"Recent changes could not be loaded",
		);
		expect(syncRuns.querySelector('[data-slot="skeleton"]')).not.toBeNull();
		const changesRetry = recentChanges.querySelector("button");
		expect(changesRetry?.textContent).toBe("Try again");
		await act(async () => changesRetry?.click());
		await settle();
		expect(catalog.getRecentChanges).toHaveBeenCalledTimes(2);
		expect(catalog.getSyncLogs).toHaveBeenCalledTimes(1);
		expect(recentChanges.textContent).toContain("Version bump");
		expect(recentChanges.textContent).not.toContain("version_bump");

		await act(async () => runs.reject(new Error("Network down")));
		await settle();
		expect(syncRuns.textContent).toContain("Sync runs could not be loaded");
		const runsRetry = syncRuns.querySelector("button");
		expect(runsRetry?.textContent).toBe("Try again");
		await act(async () => runsRetry?.click());
		await settle();
		expect(catalog.getSyncLogs).toHaveBeenCalledTimes(2);
		expect(catalog.getRecentChanges).toHaveBeenCalledTimes(2);
		expect(syncRuns.textContent).toContain("App update · app catalog");
		expect(syncRuns.textContent).toContain("Partially completed");
		expect(syncRuns.textContent).not.toContain("_");
	} finally {
		act(() => root.unmount());
		client.clear();
	}
});
