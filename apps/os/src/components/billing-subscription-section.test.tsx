import type { BillingOverview } from "@tedix/api-contract/schemas/billing";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { handleLocalRpc } from "../../dev/local-fixtures";
import { CREDIT_PLANS } from "../../dev/local-fixtures/billing";
import { BillingCreditUsage } from "./billing-credit-usage";
import { SubscriptionSection } from "./billing-subscription-section";

const { createCheckout, createPortal, listPlans } = vi.hoisted(() => ({
	createCheckout: vi.fn(),
	createPortal: vi.fn(),
	listPlans: vi.fn(),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.mock("@/lib/api", () => ({
	osApi: {
		billing: {
			createCheckout,
			createPortal,
			listPlans,
			getPaymentDetails: vi
				.fn()
				.mockResolvedValue({ email: null, method: null }),
		},
	},
}));

function overview(): BillingOverview {
	const value = (
		handleLocalRpc("/api/rpc/billing/getOverview", "POST", { json: {} })!
			.body as { json: BillingOverview }
	).json;
	return { ...value, account: { ...value.account, hasStripeCustomer: true } };
}

describe("the current billing plan", () => {
	it.each([
		{
			status: "trial",
			creditEnd: "2027-01-19T00:00:00Z",
			usageLabel: "Trial ends January 10",
			planLabel: "Trial ends January 10",
		},
		{
			status: "active",
			creditEnd: "2027-01-10T00:00:00Z",
			usageLabel: "Renews January 10, 2027",
			planLabel: "Renews January 10",
		},
		{
			status: "cancelled",
			creditEnd: "2027-01-19T00:00:00Z",
			usageLabel: "Period ends January 10, 2027",
			planLabel: "Period ends January 10",
		},
		{
			status: "active",
			creditEnd: "2026-12-10T00:00:00Z",
			usageLabel: "Period ended December 10, 2026",
			planLabel: "Renews January 10",
		},
	] as const)(
		"shows $usageLabel in Overview and $planLabel in Plan",
		({ status, creditEnd, usageLabel, planLabel }) => {
			const now = vi
				.spyOn(Date, "now")
				.mockReturnValue(Date.parse("2026-12-27T00:00:00Z"));
			const client = new QueryClient();
			try {
				const value = overview();
				value.account = {
					...value.account,
					status,
					billingMode: status === "trial" ? "trial" : "stripe",
					hasPaidPlan: status === "active",
					hasStripeCustomer: false,
					periodEnd: "2027-01-10T00:00:00Z",
				};
				value.credits = { ...value.credits, periodEnd: creditEnd };
				const usage = document.createElement("div");
				usage.innerHTML = renderToStaticMarkup(
					<BillingCreditUsage overview={value} />,
				);
				const balance = [...usage.querySelectorAll("dt")].find(
					(label) => label.textContent === "Left from plan",
				);
				expect(balance?.parentElement?.lastElementChild?.textContent).toBe(
					usageLabel,
				);
				const plan = renderToStaticMarkup(
					<QueryClientProvider client={client}>
						<SubscriptionSection overview={value} />
					</QueryClientProvider>,
				);
				expect(plan).toContain(planLabel);
			} finally {
				client.clear();
				now.mockRestore();
			}
		},
	);

	it("displays the subscribe hint when opening the portal conflicts", async () => {
		const hint = "No active subscription. Subscribe first.";
		createPortal.mockRejectedValue(
			Object.assign(new Error(hint), { code: "CONFLICT" }),
		);
		listPlans.mockResolvedValue(CREDIT_PLANS);
		const container = document.createElement("div");
		const root = createRoot(container);
		const client = new QueryClient();
		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={client}>
						<SubscriptionSection overview={overview()} />
					</QueryClientProvider>,
				);
			});
			const portalButton = [...container.querySelectorAll("button")].find(
				(button) => button.textContent === "Manage in portal",
			);
			await act(async () => portalButton!.click());
			await vi.waitFor(async () => {
				await act(async () => {});
				expect(container.textContent).toContain(hint);
			});
		} finally {
			await act(async () => root.unmount());
			client.clear();
		}
	});

	it("prices each plan by organization fee, builder seat and active agent, with approvers and viewers free", async () => {
		listPlans.mockResolvedValue(CREDIT_PLANS);
		createCheckout.mockImplementation(() => new Promise(() => {}));
		const value = overview();
		value.account = { ...value.account, hasPaidPlan: false };
		const container = document.createElement("div");
		const root = createRoot(container);
		const client = new QueryClient();
		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={client}>
						<SubscriptionSection overview={value} />
					</QueryClientProvider>,
				);
			});
			for (
				let i = 0;
				i < 50 && !container.textContent?.includes("organization fee");
				i++
			) {
				await act(
					async () => new Promise((resolve) => setTimeout(resolve, 10)),
				);
			}
			const text = container.textContent;
			expect(text).toContain("€49 a month organization fee");
			expect(text).toContain("1 builder included");
			expect(text).toContain("€15 a month for each active agent, up to 3");
			expect(text).toContain(
				"€15 a month for each active agent, €12 above 100",
			);
			expect(text).toContain("€500 a month for each organization");
			expect(text).toContain("€8 a month for each builder");
			expect(text).toContain("Approvers and viewers are free.");

			const planButtons = [...container.querySelectorAll("button")].filter(
				(button) => button.textContent?.startsWith("Choose "),
			);
			expect(planButtons.map((button) => button.textContent)).toEqual([
				"Choose Solo",
				"Choose Startup",
				"Choose Agency",
			]);
			await act(async () => planButtons[1]!.click());
			expect(createCheckout).toHaveBeenCalledWith({
				tier: "startup",
			});
			await vi.waitFor(async () => {
				await act(async () => {});
				expect(planButtons.every((button) => button.disabled)).toBe(true);
			});
		} finally {
			await act(async () => root.unmount());
			client.clear();
		}
	});
});
