import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { BudgetPoliciesPanel } from "./admin-payments-budgets-panel";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ disablePolicy: vi.fn() }));

vi.mock("@/lib/query-options/billing", () => ({
	mcpPaymentsDisablePolicyMutationOptions: () => ({
		mutationFn: mocks.disablePolicy,
	}),
}));
vi.mock("@/lib/os-query-options", () => ({
	osQueryKeys: { mcpPaymentsPolicies: () => ["policies"] },
}));
vi.mock("@/components/set-budget-policy-dialog", () => ({
	SetBudgetPolicyDialog: () => null,
}));

const button = (label: string, scope: ParentNode = document) =>
	Array.from(scope.querySelectorAll("button")).find(
		(b) => b.textContent?.trim() === label,
	);

it("disables a budget only after confirmation and shows a plain failure", async () => {
	mocks.disablePolicy.mockRejectedValue(new TypeError("Failed to fetch"));
	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const settle = () => act(() => new Promise((resolve) => setTimeout(resolve)));
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<BudgetPoliciesPanel
						latestSettlement={undefined}
						policies={[
							{
								id: "policy-1",
								toolId: null,
								appSlug: null,
								tediId: null,
								enabled: true,
								windowSeconds: 86_400,
								mode: "block",
								maxAmount: "5.00",
								currency: "USD",
								network: "base",
							} as never,
						]}
					/>
				</QueryClientProvider>,
			);
		});

		await act(async () => button("Disable")?.click());
		await settle();
		expect(document.body.textContent).toContain(
			"Disable the budget for All paid tools?",
		);
		expect(mocks.disablePolicy).not.toHaveBeenCalled();

		const dialog = document.querySelector('[role="alertdialog"]');
		await act(async () =>
			button("Disable budget", dialog ?? document)?.click(),
		);
		await settle();
		expect(mocks.disablePolicy.mock.calls[0]?.[0]).toEqual({ id: "policy-1" });
		expect(document.body.textContent).toContain(
			"The budget could not be disabled. Try again.",
		);
		expect(document.body.textContent).not.toContain("Failed to fetch");
	} finally {
		act(() => root.unmount());
		host.remove();
	}
});
