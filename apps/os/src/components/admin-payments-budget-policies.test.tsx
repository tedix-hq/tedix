/**
 * Budget policies on /admin/payments: setting and disabling a budget call the
 * contract and the policy list refetches, so the panel shows the change.
 */
import {
	QueryClient,
	QueryClientProvider,
	useQuery,
} from "@tanstack/react-query";
import type { McpPaymentPolicy } from "@tedix/api-contract/schemas/mcp-payments";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({
	policies: [] as unknown[],
	calls: [] as Array<{ path: string; input: unknown }>,
}));
vi.mock("@/lib/api", () => {
	const client = (path: string[]): unknown =>
		new Proxy(
			(input: unknown) => {
				const key = path.join(".");
				h.calls.push({ path: key, input });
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

const { BudgetPoliciesPanel } = await import("./admin-payments-page");
const { mcpPaymentsPoliciesQueryOptions } =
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

async function mount() {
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
			<QueryClientProvider client={client}>
				<Harness />
			</QueryClientProvider>,
		),
	);
	await settle();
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
