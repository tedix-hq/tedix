import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { OrganizationStatusSummary } from "./organization-status-summary";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
	inventory: vi.fn(),
	permissions: [] as string[],
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		billing: { getOverview: vi.fn() },
		connections: { getConnectionsOverview: vi.fn() },
		controlPlane: {
			listPlatformCronHealth: vi.fn().mockResolvedValue({ schedules: [] }),
		},
		organizations: { listAutomationInventory: mocks.inventory },
	},
}));

vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({
		data: {
			organization: { name: "Example" },
			authority: {
				role: "admin",
				permissions: mocks.permissions,
				machineScopes: [],
			},
		},
	}),
}));

vi.mock("@/components/kumo/link", () => ({
	Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
}));

it("keeps the inventory from organization admins and loads the next organization page for platform admins", async () => {
	mocks.inventory
		.mockResolvedValueOnce({
			organizations: [
				{
					organizationId: "org-a",
					organizationName: "Alpha",
					skillSchedules: 4,
					factories: { healthy: 2, paused: 1 },
					osAppTriggers: { enabled: 3, disabled: 2 },
				},
			],
			nextCursor: "org-a",
		})
		.mockResolvedValueOnce({
			organizations: [
				{
					organizationId: "org-b",
					organizationName: "Beta",
					skillSchedules: 0,
					factories: { healthy: 0, paused: 0 },
					osAppTriggers: { enabled: 0, disabled: 0 },
				},
			],
			nextCursor: null,
		});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	const root = createRoot(host);
	const render = () =>
		act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<OrganizationStatusSummary />
				</QueryClientProvider>,
			);
		});
	const rows = () =>
		Array.from(host.querySelectorAll("tbody tr"), (row) =>
			Array.from(row.querySelectorAll("td"), (cell) => cell.textContent),
		);
	try {
		await render();
		expect(host.querySelector("table")).toBeNull();
		expect(mocks.inventory).not.toHaveBeenCalled();

		mocks.permissions = ["platform:admin"];
		await render();
		await vi.waitFor(() =>
			expect(rows()).toEqual([["Alphaorg-a", "4", "3", "5"]]),
		);
		await act(async () => host.querySelector("button")?.click());
		await vi.waitFor(() =>
			expect(rows()).toEqual([
				["Alphaorg-a", "4", "3", "5"],
				["Betaorg-b", "0", "0", "0"],
			]),
		);
		expect(mocks.inventory.mock.calls.map(([input]) => input)).toEqual([
			{ after: undefined, limit: 5 },
			{ after: "org-a", limit: 5 },
		]);
	} finally {
		await act(async () => root.unmount());
		client.clear();
	}
});
