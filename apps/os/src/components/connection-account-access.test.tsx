import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ConnectionAccountAccess } from "./connection-account-access";

const { roster, catalog } = vi.hoisted(() => ({
	roster: vi.fn(),
	catalog: vi.fn(),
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
					queryFn: async () => ({
						accounts: [
							{
								providerId: "mail",
								accountId: "mail-account",
								accountGrants: {
									mode: "selected",
									tediIds: ["agent-id"],
									skills: [{ id: "skill-id", revision: 1 }],
								},
							},
						],
					}),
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
