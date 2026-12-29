import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { TooltipProvider } from "@/components/kumo/tooltip";
import {
	TEDI_ROSTER_LIMIT,
	tediRosterQueryOptions,
} from "@/lib/query-options/tedis";
import { TediRosterPanel } from "./tedi-roster-panel";

const { listTedis, updateTedi, getEntitlement } = vi.hoisted(() => ({
	listTedis: vi.fn(),
	updateTedi: vi.fn(),
	getEntitlement: vi.fn(),
}));

const canCreate = vi.hoisted(() => vi.fn(() => true));
const localSession = vi.hoisted(() => vi.fn(() => false));
vi.mock("@/lib/local-inference", async (original) => ({
	...(await original<typeof import("@/lib/local-inference")>()),
	isLocalSession: localSession,
}));
vi.mock("@/lib/tedi-permissions", () => ({
	useCanCreateTedis: canCreate,
	useCanManageTedis: () => true,
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		tedis: { list: listTedis, update: updateTedi },
		runtimeEntitlements: { get: getEntitlement },
		userSettings: {
			getContext: async () => ({
				authority: { permissions: ["billing:manage"] },
			}),
		},
	},
}));

vi.mock("@/components/kumo/link-provider", () => ({
	OsRouterLink: ({ to, ...props }: ComponentProps<"a"> & { to: string }) => (
		<a {...props} href={to} />
	),
}));

afterEach(() => vi.unstubAllGlobals());

async function mountRoster(
	check: (host: HTMLElement, client: QueryClient) => Promise<void>,
) {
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
		await check(host, client);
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

it("pauses and resumes the same tedi from its row menu", async () => {
	const tedi = { id: "scout", name: "Scout", status: "active" };
	listTedis.mockImplementation(async () => ({
		data: [{ ...tedi }],
		pagination: { total: 1 },
	}));
	updateTedi.mockImplementation(async ({ status }) => {
		tedi.status = status;
		return { ...tedi };
	});
	getEntitlement.mockResolvedValue({ entitlement: { active: true } });
	await mountRoster(async (host) => {
		for (const [label, status, badge] of [
			["Pause", "paused", "Paused"],
			["Resume", "active", "Active"],
		] as const) {
			const trigger = await vi.waitFor(() => {
				const button = host.querySelector<HTMLButtonElement>(
					'button[aria-label="Actions for Scout"]',
				);
				expect(button).not.toBeNull();
				return button!;
			});
			await act(async () =>
				trigger.dispatchEvent(
					new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
				),
			);
			const item = await vi.waitFor(() => {
				const action = [
					...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
				].find((el) => el.textContent?.startsWith(label));
				expect(action).toBeDefined();
				return action!;
			});
			await act(async () => item.click());
			await vi.waitFor(() =>
				expect(host.querySelector("tbody tr")?.textContent).toContain(badge),
			);
			expect(updateTedi.mock.calls.at(-1)?.[0]).toEqual({
				tediId: tedi.id,
				status,
			});
		}
	});
});

it("shows owners where to choose a plan when it has ended", async () => {
	listTedis.mockResolvedValue({ data: [], pagination: { total: 0 } });
	getEntitlement.mockResolvedValue({
		entitlement: { active: false, status: "cancelled" },
	});

	await mountRoster(async (host) => {
		await vi.waitFor(async () => {
			await act(async () => {});
			const notice = host.querySelector("[data-plan-ended]");
			expect(notice?.textContent).toContain("Your plan has ended");
			expect(
				notice?.querySelector('a[href="/admin/billing?tab=plan"]')?.textContent,
			).toBe("Choose a plan in Billing");
		});
	});
});

it("offers a second local tedi without reading a plan", async () => {
	localSession.mockReturnValue(true);
	getEntitlement.mockClear();
	listTedis.mockResolvedValue({
		data: [{ id: "scout", name: "Scout", status: "active" }],
		pagination: { total: 1 },
	});
	try {
		await mountRoster(async (host) => {
			await vi.waitFor(() => expect(host.textContent).toContain("Scout"));
			expect(host.querySelector('a[href="/team/new"]')?.textContent).toBe(
				"Add a tedi",
			);
			expect(host.textContent).not.toMatch(/plan|credits|billing/i);
			expect(getEntitlement).not.toHaveBeenCalled();
		});
	} finally {
		localSession.mockReturnValue(false);
	}
});

it("keeps the search box when no tedi matches, and hides it when there are none", async () => {
	getEntitlement.mockResolvedValue({
		entitlement: { active: true, planName: "Starter", maxTedis: 1 },
	});
	const searchBox = (host: HTMLElement) =>
		host.querySelector<HTMLInputElement>('input[aria-label="Search tedis"]');

	listTedis.mockImplementation(async ({ search }: { search?: string }) =>
		search
			? { data: [], pagination: { total: 0 } }
			: {
					data: [{ id: "tedi/1", name: "scout", status: "active" }],
					pagination: { total: 1 },
				},
	);
	await mountRoster(async (host) => {
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(searchBox(host)).not.toBeNull();
		});
		const input = searchBox(host);
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)?.set?.call(input, "nobody");
			input?.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(host.textContent).toContain("No tedis match");
			expect(host.textContent).toContain("Your Starter plan includes 1 tedi.");
			expect(
				host.querySelector('a[href="/admin/billing?tab=plan"]')?.textContent,
			).toBe("Compare plans in Billing");
			expect(host.querySelector('a[href="/team/new"]')).toBeNull();
		});
		expect(searchBox(host)).toBe(input);
	});

	listTedis.mockResolvedValue({ data: [], pagination: { total: 0 } });
	await mountRoster(async (host) => {
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(host.textContent).toContain("No tedis yet");
		});
		expect(searchBox(host)).toBeNull();
		expect(host.querySelector('a[href="/team/new"]')?.textContent).toBe(
			"Add a tedi",
		);
	});
});

it("hides previously loaded agents after access is denied and can recheck access", async () => {
	getEntitlement.mockResolvedValue({ entitlement: { active: true } });
	listTedis.mockResolvedValue({
		data: [
			{
				id: "agent-1",
				name: "scout",
				displayName: "Scout",
				scope: "personal",
				status: "active",
			},
		],
		pagination: { total: 1 },
	});
	await mountRoster(async (host, client) => {
		await vi.waitFor(() => expect(host.textContent).toContain("Scout"));
		listTedis.mockRejectedValueOnce({ code: "FORBIDDEN", message: "Denied" });
		await act(async () => {
			await client.invalidateQueries({
				queryKey: tediRosterQueryOptions(TEDI_ROSTER_LIMIT).queryKey,
				exact: true,
			});
		});
		await vi.waitFor(() => expect(host.textContent).not.toContain("Scout"));
		const check = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "Check access",
		);
		expect(check).toBeDefined();
		await act(async () => check!.click());
		await vi.waitFor(() => expect(host.textContent).toContain("Scout"));
	});
});

it("explains creation access without sending a member to a blocked form", async () => {
	canCreate.mockReturnValue(false);
	try {
		listTedis.mockResolvedValue({ data: [], pagination: { total: 0 } });
		getEntitlement.mockResolvedValue({ entitlement: { active: true } });
		await mountRoster(async (host) => {
			await vi.waitFor(async () => {
				await act(async () => {});
				expect(host.textContent).toContain("No tedis yet");
			});
			expect(host.querySelector('a[href="/team/new"]')).toBeNull();
			expect(host.textContent).toContain("ask an organization owner or admin");
			expect(host.textContent).not.toContain("Choose Add a tedi");
		});
	} finally {
		canCreate.mockReturnValue(true);
	}
});
