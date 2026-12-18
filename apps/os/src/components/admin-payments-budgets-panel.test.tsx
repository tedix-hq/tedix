import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { BudgetPoliciesPanel } from "./admin-payments-budgets-panel";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
	disablePolicy: vi.fn(),
	setBudget: vi.fn(),
}));

vi.mock("@/lib/query-options/billing", () => ({
	mcpPaymentsDisablePolicyMutationOptions: () => ({
		mutationFn: mocks.disablePolicy,
	}),
	mcpPaymentsSetBudgetPolicyMutationOptions: () => ({
		mutationFn: mocks.setBudget,
	}),
}));
vi.mock("@/lib/os-query-options", () => ({
	osQueryKeys: { mcpPaymentsPolicies: () => ["policies"] },
}));

const button = (label: string, scope: ParentNode = document) =>
	Array.from(scope.querySelectorAll("button")).find(
		(b) => b.textContent?.trim() === label,
	);
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve)));

it("disables a budget only after confirmation and shows a plain failure", async () => {
	mocks.disablePolicy.mockRejectedValue(new TypeError("Failed to fetch"));
	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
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

it.each(["Cancel", "Close"])(
	"clears the failed save and draft after %s and reopening",
	async (dismissLabel) => {
		mocks.setBudget.mockRejectedValue(new TypeError("Failed to fetch"));
		const client = new QueryClient();
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		const fields = () =>
			Array.from(
				document.querySelectorAll<HTMLInputElement>(
					'[role="dialog"] input[aria-label]',
				),
			);

		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={client}>
						<BudgetPoliciesPanel
							latestSettlement={undefined}
							policies={[]}
							canManage
						/>
					</QueryClientProvider>,
				);
			});
			await act(async () => button("Set budget", host)?.click());

			await act(async () => {
				const setValue = Object.getOwnPropertyDescriptor(
					HTMLInputElement.prototype,
					"value",
				)?.set;
				for (const [index, input] of fields().entries()) {
					setValue?.call(input, ["test-app", "test-tool", "5.00"][index]);
					input.dispatchEvent(new Event("input", { bubbles: true }));
				}
			});
			await act(async () => button("Save budget")?.click());
			await settle();
			expect(document.body.textContent).toContain("Budget not saved");
			expect(
				document.querySelector('[role="dialog"][data-open]'),
			).not.toBeNull();

			await act(async () => {
				if (dismissLabel === "Close") {
					document
						.querySelector<HTMLButtonElement>('button[aria-label="Close"]')
						?.click();
				} else {
					button("Cancel")?.click();
				}
			});
			expect(document.querySelector('[role="dialog"][data-open]')).toBeNull();
			await act(async () => button("Set budget", host)?.click());

			expect(fields().map((input) => input.value)).toEqual(["", "", ""]);
			expect(document.body.textContent).not.toContain("Budget not saved");
		} finally {
			act(() => root.unmount());
			host.remove();
		}
	},
);
