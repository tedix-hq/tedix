import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("@/lib/api", () => {
	const unused = async () => {
		throw new Error("The panel must read seeded data only");
	};
	return {
		osApi: {
			catalog: {
				getToolTests: unused,
				getToolTestStats: unused,
				getDriftReports: unused,
				getAppChangelog: unused,
			},
			userSettings: { getContext: unused },
		},
	};
});
import { CatalogQualityPanel } from "./catalog-quality-panel";
import {
	catalogAppChangelogQueryOptions,
	catalogDriftReportsQueryOptions,
	catalogToolTestStatsQueryOptions,
	catalogToolTestsQueryOptions,
	operationalContextQueryOptions,
} from "@/lib/os-query-options";

const APP_ID = "0b6c1f0e-3f4d-4a53-9a43-3c1a0b7a1f10";
const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

async function mountPanel(permissions: string[]) {
	(
		globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
	).IS_REACT_ACT_ENVIRONMENT = true;
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	client.setQueryData(operationalContextQueryOptions().queryKey, {
		authority: { permissions, machineScopes: [] },
	} as never);
	client.setQueryData(catalogToolTestsQueryOptions(APP_ID).queryKey, {
		tests: [
			{
				id: "t1",
				toolName: "send_message",
				testedAt: new Date().toISOString(),
				success: true,
				latencyMs: 120,
				errorMessage: null,
			},
			{
				id: "t2",
				toolName: "list_channels",
				testedAt: new Date().toISOString(),
				success: false,
				latencyMs: null,
				errorMessage: "Upstream timed out",
			},
		],
		total: 2,
		pagination: { limit: 20, offset: 0, hasMore: false },
	} as never);
	client.setQueryData(catalogToolTestStatsQueryOptions().queryKey, {
		totalTests: 10,
		overallSuccessRate: 0.9,
	} as never);
	client.setQueryData(catalogDriftReportsQueryOptions(APP_ID).queryKey, {
		reports: [
			{
				id: "d1",
				catalogAppId: APP_ID,
				catalogAppName: "Acme",
				addedTools: 2,
				removedTools: 1,
				changedTools: 0,
				summary: "Upstream tool list changed",
				checkedAt: new Date().toISOString(),
				resolvedAt: null,
			},
		],
	} as never);
	client.setQueryData(catalogAppChangelogQueryOptions(APP_ID).queryKey, {
		changes: [
			{
				id: "c1",
				catalogAppId: APP_ID,
				changeType: "version_bump",
				fieldName: null,
				oldValue: null,
				newValue: null,
				versionBefore: "1.0.0",
				versionAfter: "1.1.0",
				detectedAt: new Date().toISOString(),
				syncLogId: null,
			},
		],
		total: 1,
	} as never);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	cleanups.push(() => {
		act(() => root.unmount());
		client.clear();
		host.remove();
	});
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>
				<CatalogQualityPanel catalogAppId={APP_ID} />
			</QueryClientProvider>,
		);
	});
	return host;
}

describe("CatalogQualityPanel", () => {
	it("renders tool tests, drift reports and the changelog for permitted roles", async () => {
		const host = await mountPanel(["apps:read", "catalog:manage"]);
		const text = host.textContent ?? "";
		expect(text).toContain("50% of last 2 passed");
		expect(text).toContain("90% across the catalog");
		expect(text).toContain("send_message");
		expect(text).toContain("Passed");
		expect(text).toContain("Upstream timed out");
		expect(text).toContain("Upstream tool list changed");
		expect(text).toContain("2 added · 1 removed · 0 changed");
		expect(text).toContain("Version 1.0.0 → 1.1.0");
	});

	it("renders nothing for roles without catalog access", async () => {
		const host = await mountPanel(["apps:read"]);
		expect(host.textContent).toBe("");
	});
});
