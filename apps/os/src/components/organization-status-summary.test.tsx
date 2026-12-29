import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { OperationalContextSection } from "./operational-context-section";
import { OrganizationStatusSummary } from "./organization-status-summary";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
	connections: vi.fn(),
	inventory: vi.fn(),
	scheduleHealth: vi.fn(),
	role: "admin",
	permissions: [] as string[],
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		billing: {
			getOverview: async () => ({
				account: { status: "trial" },
				plan: { name: "Starter" },
				admission: {
					available: false,
					blockingReason: "monthly_credit_limit_reached",
				},
				credits: {
					usedCredits: 98,
					includedCredits: 100,
					remainingIncludedCredits: 2,
					setAsideCredits: 0,
					topUpCredits: 0,
					replyCredits: 8,
					payAsYouGo: { enabled: false, spentMicros: 0 },
				},
			}),
		},
		runtimeEntitlements: { get: async () => ({ entitlement: null }) },
		members: { listMembers: vi.fn() },
		connections: { getConnectionsOverview: mocks.connections },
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
			purpose: { access: "restricted" },
			authority: {
				role: mocks.role,
				permissions: mocks.permissions,
				machineScopes: [],
			},
		},
	}),
}));

vi.mock("@/components/kumo/link", () => ({
	Link: ({ children, href }: { children: ReactNode; href: string }) => (
		<a href={href}>{children}</a>
	),
}));

beforeEach(() => {
	mocks.role = "admin";
	mocks.permissions = [];
	mocks.inventory.mockReset().mockResolvedValue({
		organizations: [],
		nextCursor: null,
	});
	mocks.scheduleHealth.mockReset().mockResolvedValue({ schedules: [] });
});

it("shows members status and personal connections but reserves admin links for authorized viewers", async () => {
	mocks.permissions = ["apps:read", "billing:read"];
	mocks.connections.mockResolvedValueOnce({
		rows: [{ accountState: "expired", hasStoredGrant: false, provider: {} }],
	});
	const client = new QueryClient();
	const host = document.createElement("div");
	const root = createRoot(host);
	const render = (role: string) =>
		act(async () => {
			mocks.role = role;
			root.render(
				<QueryClientProvider client={client}>
					<OrganizationStatusSummary />
					<OperationalContextSection
						localEvaluation={false}
						localInferenceEnabled={false}
						MembersLinkComponent={({ to, children }) => (
							<a href={to}>{children}</a>
						)}
					/>
				</QueryClientProvider>,
			);
		});
	const links = () => Array.from(host.querySelectorAll("a"), (a) => a.pathname);
	try {
		await render("member");
		await vi.waitFor(() => {
			expect(host.textContent).toContain("Needs attention");
			expect(host.textContent).toContain("Plan and credits");
		});
		expect(host.textContent).toContain("Purpose");
		expect(host.textContent).toContain("AI usage and limits");
		expect(links()).toEqual(["/account/connections"]);
		await render("admin");
		expect(links().sort()).toEqual([
			"/account/connections",
			"/admin/billing",
			"/admin/billing",
			"/admin/connections",
			"/admin/organization",
		]);
	} finally {
		await act(async () => root.unmount());
		client.clear();
	}
});

it("keeps a small trial balance visible and counts only accounts, including unchecked keys", async () => {
	mocks.permissions = ["billing:read", "apps:read"];
	mocks.connections.mockResolvedValueOnce({
		verificationComplete: true,
		referencesComplete: true,
		rows: [
			{
				provider: { connectionType: "api_key" },
				accountState: "present",
				connection: { status: "active" },
			},
			{ provider: { connectionType: "oauth" }, accountState: "missing" },
		],
	});
	const client = new QueryClient();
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
		await act(async () => {
			await vi.waitFor(() => expect(client.isFetching()).toBe(0));
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(host.textContent).toContain(
			"0 of 1 accounts are connected. 1 account was not checked.",
		);
		expect(host.textContent).toContain(
			"98 of 100 credits used · 2 credits left from trial",
		);
		expect(host.textContent).toContain("Too few credits to start a reply");
		expect(host.querySelector("ul")?.textContent).not.toMatch(
			/limit reached|needs attention|connected again/i,
		);
	} finally {
		await act(async () => root.unmount());
		client.clear();
	}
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
		expect(mocks.scheduleHealth).not.toHaveBeenCalled();

		mocks.permissions = ["platform:admin"];
		await render();
		await vi.waitFor(() => expect(rows()).toHaveLength(1));
		expect(host.querySelectorAll('thead th[scope="col"]')).toHaveLength(
			host.querySelectorAll("tbody td").length,
		);

		await act(async () => {
			void client.refetchQueries({ type: "active" });
		});
		expect(mocks.inventory).toHaveBeenCalledTimes(2);
		const loadMore = host.querySelector("button");
		expect(loadMore?.disabled).toBe(false);
		expect(loadMore?.querySelector('[role="status"]')).toBeNull();

		await act(async () => loadMore?.click());
		await vi.waitFor(() => expect(loadMore?.disabled).toBe(true));
		expect(loadMore?.querySelector('[role="status"][aria-label]')).toBeTruthy();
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
				[expect.stringMatching(/Alpha.*org-a/), "4", "3", "5"],
				[expect.stringMatching(/Beta.*org-b/), "0", "0", "0"],
			]),
		);
		expect(mocks.inventory.mock.lastCall?.[0]).toMatchObject({
			after: "org-a",
		});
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

		await act(async () => request.reject(new Error("Request failed")));
		await vi.waitFor(() =>
			expect(section?.querySelector('[role="alert"]')).toBeTruthy(),
		);
		const retry = Array.from(section?.querySelectorAll("button") ?? []).find(
			(button) => button.textContent === "Try again",
		);
		await act(async () => retry?.click());
		await vi.waitFor(() =>
			expect(section?.textContent).toMatch(/no maintenance schedules/i),
		);
		expect(section?.querySelector('[role="alert"]')).toBeNull();
		expect(mocks.scheduleHealth).toHaveBeenCalledTimes(2);
	} finally {
		await act(async () => root.unmount());
		client.clear();
	}
});
