import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { OrganizationStatusSummary } from "./organization-status-summary";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
	inventory: vi.fn(),
	scheduleHealth: vi.fn(),
	permissions: [] as string[],
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		billing: { getOverview: vi.fn() },
		connections: { getConnectionsOverview: vi.fn() },
		controlPlane: {
			listPlatformCronHealth: mocks.scheduleHealth,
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

beforeEach(() => {
	mocks.permissions = [];
	mocks.inventory.mockReset().mockResolvedValue({
		organizations: [],
		nextCursor: null,
	});
	mocks.scheduleHealth.mockReset().mockResolvedValue({ schedules: [] });
});

it("keeps the inventory from organization admins and loads the next organization page for platform admins", async () => {
	const background = Promise.withResolvers<unknown>();
	const nextPage = Promise.withResolvers<unknown>();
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
		.mockReturnValueOnce(background.promise)
		.mockReturnValueOnce(nextPage.promise);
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
		expect(
			Array.from(host.querySelectorAll("thead th"), (cell) =>
				cell.getAttribute("scope"),
			),
		).toEqual(["col", "col", "col", "col"]);

		await act(async () => {
			void client.refetchQueries({ type: "active" });
		});
		expect(mocks.inventory).toHaveBeenCalledTimes(2);
		const loadMore = host.querySelector("button");
		expect(loadMore?.textContent).toBe("Load more");
		expect(loadMore?.disabled).toBe(false);
		expect(loadMore?.querySelector('[role="status"]')).toBeNull();

		await act(async () => loadMore?.click());
		await vi.waitFor(() => expect(loadMore?.disabled).toBe(true));
		expect(loadMore?.textContent).toBe("Load more");
		expect(
			loadMore?.querySelector('[role="status"][aria-label="Loading"]'),
		).toBeTruthy();
		await act(async () =>
			nextPage.resolve({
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
			}),
		);
		await vi.waitFor(() =>
			expect(rows()).toEqual([
				["Alphaorg-a", "4", "3", "5"],
				["Betaorg-b", "0", "0", "0"],
			]),
		);
		expect(mocks.inventory.mock.calls.map(([input]) => input)).toEqual([
			{ after: undefined, limit: 5 },
			{ after: undefined, limit: 5 },
			{ after: "org-a", limit: 5 },
		]);
	} finally {
		await act(async () => root.unmount());
		client.clear();
	}
});

it("shows a skeleton and lets platform admins retry a failed schedule health request", async () => {
	mocks.permissions = ["platform:admin"];
	const request = Promise.withResolvers<never>();
	mocks.scheduleHealth.mockReturnValueOnce(request.promise);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	const root = createRoot(host);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<OrganizationStatusSummary />
				</QueryClientProvider>,
			);
		});
		const section = Array.from(host.querySelectorAll("h2"))
			.find((heading) => heading.textContent === "Maintenance schedule health")
			?.closest("section");
		expect(section?.querySelector('[data-slot="skeleton"]')).toBeTruthy();
		expect(section?.textContent).not.toContain("Loading schedule health");

		await act(async () => request.reject(new Error("Request failed")));
		await vi.waitFor(() =>
			expect(section?.querySelector('[role="alert"]')?.textContent).toContain(
				"Schedule health could not be loaded",
			),
		);
		const retry = Array.from(section?.querySelectorAll("button") ?? []).find(
			(button) => button.textContent === "Retry",
		);
		expect(retry).toBeDefined();
		await act(async () => retry?.click());
		await vi.waitFor(() =>
			expect(section?.textContent).toContain(
				"No maintenance schedules are registered.",
			),
		);
		expect(section?.querySelector('[role="alert"]')).toBeNull();
		expect(mocks.scheduleHealth).toHaveBeenCalledTimes(2);
	} finally {
		await act(async () => root.unmount());
		client.clear();
	}
});
