import {
	QueryClient,
	QueryClientProvider,
	useQuery,
} from "@tanstack/react-query";
import type { McpPaymentPolicy } from "@tedix/api-contract/schemas/mcp-payments";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({
	policies: [] as unknown[],
	accounts: [] as unknown[],
	reservations: [] as unknown[],
	permissions: ["billing:read", "billing:manage"],
	calls: [] as Array<{ path: string; input: unknown }>,
}));
vi.mock("@/lib/api", () => {
	const client = (path: string[]): unknown =>
		new Proxy(
			(input: unknown) => {
				const key = path.join(".");
				h.calls.push({ path: key, input });
				if (key === "userSettings.getContext") {
					return Promise.resolve({
						authority: { permissions: h.permissions },
					});
				}
				if (key === "mcpPayments.listEvents") {
					return Promise.resolve({ events: [] });
				}
				if (key === "mcpPayments.spendSummary") {
					return Promise.resolve({ summary: [], totals: [] });
				}
				if (key === "mcpPayments.listAccounts") {
					return Promise.resolve({ accounts: h.accounts });
				}
				if (key === "mcpPayments.listReservations") {
					return Promise.resolve({ reservations: h.reservations });
				}
				if (key === "mcpPayments.registerAccount") {
					const account = {
						...(input as object),
						id: "account-1",
						status: "active",
						appSlug: null,
						tediId: null,
					};
					h.accounts = [account];
					return Promise.resolve({ account });
				}
				if (key === "mcpPayments.setBudgetPolicy") {
					const policy = policyRow("new-policy", {
						toolId: (input as { toolId?: string }).toolId ?? null,
						maxAmount: (input as { maxAmount: string }).maxAmount,
					});
					h.policies = [policy, ...h.policies];
					return Promise.resolve({ policy });
				}
				if (key === "mcpPayments.disablePolicy") {
					const id = (input as { id: string }).id;
					h.policies = h.policies.map((policy) =>
						(policy as McpPaymentPolicy).id === id
							? { ...(policy as McpPaymentPolicy), enabled: false }
							: policy,
					);
					return Promise.resolve({ policy: h.policies[0] });
				}
				return Promise.resolve({ policies: h.policies });
			},
			{
				get: (_target, name) =>
					typeof name === "string" ? client([...path, name]) : undefined,
			},
		);
	return { osApi: client([]) };
});

function policyRow(
	id: string,
	overrides: Partial<McpPaymentPolicy> = {},
): McpPaymentPolicy {
	return {
		id,
		organizationId: "org-1",
		tediId: null,
		appSlug: null,
		toolId: "search",
		currency: "USDC",
		network: "solana-devnet",
		enabled: true,
		maxAmount: "5",
		maxTransactionAmount: null,
		allowedRecipients: null,
		allowedTools: null,
		windowSeconds: 86_400,
		mode: "enforce",
		createdBy: null,
		updatedBy: null,
		createdAt: "2026-12-01 00:00:00",
		updatedAt: "2026-12-01 00:00:00",
		...overrides,
	};
}

const { AdminPaymentsPage, BudgetPoliciesPanel } =
	await import("./admin-payments-page");
const { mcpPaymentsPoliciesQueryOptions, operationalContextQueryOptions } =
	await import("@/lib/os-query-options");

const unmounts: Array<() => void> = [];
afterEach(() => {
	for (const unmount of unmounts.splice(0)) act(() => unmount());
	h.calls.length = 0;
	document.body.replaceChildren();
});

function Harness() {
	const policies = useQuery(mcpPaymentsPoliciesQueryOptions({ limit: 100 }));
	return (
		<BudgetPoliciesPanel
			policies={policies.data?.policies ?? []}
			latestSettlement={undefined}
		/>
	);
}

async function settle() {
	await act(async () => {
		for (let tick = 0; tick < 8; tick += 1)
			await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

async function mount(content: ReactNode = <Harness />) {
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false },
			mutations: { retry: false },
		},
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	unmounts.push(() => root.unmount());
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>{content}</QueryClientProvider>,
		),
	);
	await settle();
	return client;
}

const button = (text: string) =>
	[...document.body.querySelectorAll<HTMLButtonElement>("button")].find(
		(candidate) => candidate.textContent?.trim() === text,
	);

async function click(element: HTMLElement | undefined) {
	if (!element) throw new Error("missing control");
	await act(async () => {
		element.click();
	});
	await settle();
}

async function type(input: HTMLInputElement, value: string) {
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)!.set!.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

describe("budget policies panel", () => {
	it("sets a budget and refreshes the list", async () => {
		h.policies = [];
		await mount();
		expect(document.body.textContent).toContain("No managed payment policies");

		await click(button("Set budget"));
		const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
		await type(
			dialog.querySelector<HTMLInputElement>('input[aria-label="Tool"]')!,
			"search",
		);
		await type(
			dialog.querySelector<HTMLInputElement>(
				'input[aria-label="Budget (USDC)"]',
			)!,
			"12.5",
		);
		await click(button("Save budget"));

		expect(
			h.calls.find((call) => call.path === "mcpPayments.setBudgetPolicy")
				?.input,
		).toMatchObject({ toolId: "search", maxAmount: "12.5" });
		expect(document.body.querySelector('[role="dialog"]')).toBeNull();
		expect(document.body.textContent).toContain("12.5 USDC");
		expect(document.body.textContent).not.toContain("No managed payment");
	});

	it("disables a policy and refreshes the list", async () => {
		h.policies = [policyRow("policy-1")];
		await mount();
		expect(document.body.textContent).toContain("Active");

		await click(button("Disable"));

		expect(
			h.calls.find((call) => call.path === "mcpPayments.disablePolicy")?.input,
		).toEqual({ id: "policy-1" });
		expect(document.body.textContent).toContain("Disabled");
		expect(button("Disable")).toBeUndefined();
	});
});

it("loads both Payments tabs and refreshes accounts after public-address registration", async () => {
	h.policies = [];
	h.accounts = [];
	h.reservations = [];
	const client = await mount(
		<AdminPaymentsPage
			search={{ hours: 24, status: "all" }}
			onSearchChange={() => {}}
		/>,
	);
	expect(
		document.querySelector('[role="tab"][aria-selected="true"]')?.textContent,
	).toBe("Budgets");

	await click(button("Accounts"));
	expect(h.calls).toContainEqual({
		path: "mcpPayments.listAccounts",
		input: {},
	});
	expect(document.body.textContent).toContain(
		"No TedixPay accounts have been registered.",
	);

	await click(button("Register account"));
	const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
	await type(
		dialog.querySelector<HTMLInputElement>("#register-payment-label")!,
		"Test wallet",
	);
	await type(
		dialog.querySelector<HTMLInputElement>("#register-payment-publicAddress")!,
		"public-address-1",
	);
	await click(
		dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!,
	);

	expect(h.calls).toContainEqual({
		path: "mcpPayments.registerAccount",
		input: {
			label: "Test wallet",
			publicAddress: "public-address-1",
			network: "solana-devnet",
			asset: "USDC",
		},
	});
	expect(document.body.textContent).toContain("Test wallet");
	expect(document.body.textContent).toContain("public-address-1");

	h.permissions = ["billing:read"];
	await act(async () => {
		await client.invalidateQueries({
			queryKey: operationalContextQueryOptions().queryKey,
		});
	});
	await settle();
	expect(button("Register account")).toBeUndefined();
	expect(button("Budgets")).toBeUndefined();
	expect(document.body.textContent).toContain("Test wallet");

	await click(button("Reservations"));
	expect(h.calls).toContainEqual({
		path: "mcpPayments.listReservations",
		input: {},
	});
	expect(document.body.textContent).toContain(
		"No TedixPay reservations have been recorded.",
	);

	h.reservations = [
		{
			id: "reservation-1",
			toolId: "paid-search",
			appSlug: "search",
			network: "solana-devnet",
			status: "reserved",
			amount: "0.001",
			currency: "USDC",
			expiresAt: "2026-12-10T18:00:00Z",
		},
	];
	await click(button("Accounts"));
	await click(button("Reservations"));
	expect(document.body.textContent).toContain("paid-search");
	expect(document.body.textContent).toContain("0.001 USDC");
	expect(document.body.textContent).toContain("reserved");
});
