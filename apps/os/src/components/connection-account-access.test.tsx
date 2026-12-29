import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ConnectionAccountAccess } from "./connection-account-access";

const { roster, catalog, accountAccess } = vi.hoisted(() => ({
	roster: vi.fn(),
	catalog: vi.fn(),
	accountAccess: vi.fn(),
}));

vi.mock("@/lib/query-options/tedis", () => ({
	tediRosterQueryOptions: () => ({ queryKey: ["roster"], queryFn: roster }),
}));

vi.mock("@/lib/query-options/skills", () => ({
	skillCatalogQueryOptions: () => ({ queryKey: ["catalog"], queryFn: catalog }),
}));

vi.mock("@/lib/os-query-options", () => ({
	osQuery: {
		connections: {
			listOrganizationAccountAccess: {
				queryOptions: () => ({
					queryKey: ["account-access"],
					queryFn: accountAccess,
				}),
			},
		},
	},
}));

it.each([
	{ lookup: "tedi roster", failed: roster, id: "agent-id", name: "Mail agent" },
	{
		lookup: "skill catalog",
		failed: catalog,
		id: "skill-id",
		name: "Read mail",
	},
])(
	"keeps account rows visible when the $lookup fails",
	async ({ failed, id, name }) => {
		accountAccess.mockResolvedValue({
			accounts: [
				{
					providerId: "mail",
					providerName: "Mail",
					accountId: "mail-account",
					ownerClass: "personal",
					accountGrants: {
						mode: "selected",
						tediIds: ["agent-id"],
						skills: [{ id: "skill-id", revision: 1 }],
					},
				},
			],
		});
		roster.mockResolvedValue({
			data: [{ id: "agent-id", name: "Mail agent" }],
		});
		catalog.mockResolvedValue({
			entries: [{ id: "skill-id", title: "Read mail" }],
		});
		failed.mockRejectedValue(new Error("Directory unavailable"));

		const container = document.createElement("div");
		const root = createRoot(container);
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={client}>
						<ConnectionAccountAccess />
					</QueryClientProvider>,
				);
			});
			await vi.waitFor(() => {
				const row = container.querySelector(
					'[data-account-row="mail-account"]',
				);
				expect(row?.textContent).toContain(id);
				expect(row?.textContent).not.toContain(name);
				expect(row?.querySelector("a")).toBeNull();
				expect(container.textContent).toContain(
					"Some agent or skill names could not be loaded.",
				);
				expect(container.querySelector('[data-list-state="error"]')).toBeNull();
			});
		} finally {
			await act(async () => root.unmount());
			client.clear();
		}
	},
);

it("names each server, filters stale accounts and says when none are stale", async () => {
	roster.mockResolvedValue({ data: [] });
	catalog.mockResolvedValue({ entries: [] });
	const account = (id: string, name: string, lastUsedAt: string | null) => ({
		providerId: id,
		providerName: name,
		accountId: null,
		ownerClass: "organization",
		label: null,
		providerGrants: { mode: "all" },
		accountGrants: null,
		lastUsedAt,
	});
	const recent = account(
		"3nzknuud0xmbmgxrmypepiocp9u",
		"Home approval test target",
		"2026-12-26T00:00:00.000Z",
	);
	accountAccess.mockResolvedValue({
		accounts: [
			recent,
			{ ...account("old", "Old mail OAuth", null), accountId: "old-mail" },
		],
	});

	const container = document.createElement("div");
	const root = createRoot(container);
	const client = new QueryClient();
	const rows = () =>
		[...container.querySelectorAll("[data-account-row]")].map((row) =>
			[...row.querySelectorAll("td")].map((cell) => cell.textContent),
		);
	const toggle = () =>
		act(async () => {
			container.querySelector<HTMLElement>('[role="switch"]')!.click();
		});
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<ConnectionAccountAccess now={new Date("2026-12-27T00:00:00.000Z")} />
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() => expect(rows()).toHaveLength(2));
		expect(
			[...container.querySelectorAll("td a")].map((link) =>
				link.getAttribute("href"),
			),
		).toEqual([
			`/admin/connections?check=${recent.providerId}`,
			"/admin/connections?check=old&connectionInstanceId=old-mail",
		]);
		expect(rows()).toEqual([
			[
				"Home approval test target",
				"Everyone in the organization",
				expect.any(String),
			],
			["Old mail", "Everyone in the organization", "No recorded use"],
		]);

		await toggle();
		expect(rows().map(([name]) => name)).toEqual(["Old mail"]);

		accountAccess.mockResolvedValue({ accounts: [recent] });
		await act(() => client.refetchQueries({ queryKey: ["account-access"] }));
		await vi.waitFor(() =>
			expect(container.textContent).toContain("No unused accounts"),
		);
		expect(rows()).toEqual([]);
	} finally {
		await act(async () => root.unmount());
		client.clear();
	}
});
