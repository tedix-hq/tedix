import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { TooltipProvider } from "@/components/kumo/tooltip";
import { TediRosterPanel } from "./tedi-roster-panel";

const { listTedis, getEntitlement } = vi.hoisted(() => ({
	listTedis: vi.fn(),
	getEntitlement: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		tedis: { list: listTedis },
		runtimeEntitlements: { get: getEntitlement },
	},
}));

vi.mock("@/components/kumo/link-provider", () => ({
	OsRouterLink: ({ to, ...props }: ComponentProps<"a"> & { to: string }) => (
		<a {...props} href={to} />
	),
}));

afterEach(() => vi.unstubAllGlobals());

async function mountRoster(check: (host: HTMLElement) => Promise<void>) {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<TooltipProvider>
						<TediRosterPanel />
					</TooltipProvider>
				</QueryClientProvider>,
			);
		});
		await check(host);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
}

it("renders the tedi link, role and actions in both roster layouts", async () => {
	listTedis.mockResolvedValue({
		data: [
			{
				id: "tedi/1",
				name: "scout",
				displayName: "Scout",
				personality: "Role: Research assistant",
				scope: "personal",
				status: "active",
			},
		],
		pagination: { total: 1 },
	});
	getEntitlement.mockResolvedValue({ entitlement: { active: true } });

	await mountRoster(async (host) => {
		await vi.waitFor(async () => {
			await act(async () => {});
			for (const selector of ["li", "tbody tr"]) {
				const row = host.querySelector(selector);
				expect(
					row?.querySelector('a[href="/team/tedi%2F1"]')?.textContent,
				).toContain("Scout");
				expect(row?.textContent).toContain("Research assistant");
				expect(row?.textContent).toContain("Personal");
				expect(
					row?.querySelector('button[aria-label="Actions for Scout"]'),
				).not.toBeNull();
			}
			expect(host.textContent).not.toContain("Tedis cannot run");
		});
	});
});

it("shows the billing link when the runtime plan is inactive", async () => {
	listTedis.mockResolvedValue({ data: [], pagination: { total: 0 } });
	getEntitlement.mockResolvedValue({
		entitlement: { active: false, planName: "Team" },
	});

	await mountRoster(async (host) => {
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(host.textContent).toContain(
				"Team is inactive, so tedis cannot use models.",
			);
			expect(host.querySelector('a[href="/admin/billing"]')?.textContent).toBe(
				"Review billing",
			);
		});
	});
});
