import type {
	BillingLedgerOutput,
	CostDrilldownOutput,
} from "@tedix/api-contract/contracts/org-usage";
import { ORG_ID } from "../../dev/local-fixtures/core";
import type { BillingOverview } from "@tedix/api-contract/schemas/billing";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { handleLocalRpc } from "../../dev/local-fixtures";
import { CREDIT_PLANS } from "../../dev/local-fixtures/billing";
import { BillingCreditUsage } from "./billing-credit-usage";
import { PlanAiLimitDialog } from "./billing-plan-ai-limit";
import { SubscriptionSection } from "./billing-subscription-section";

const { createCheckout, createPortal, listPlans, previewCheckout } = vi.hoisted(
	() => ({
		createCheckout: vi.fn(),
		createPortal: vi.fn(),
		listPlans: vi.fn(),
		previewCheckout: vi.fn(async ({ tier }: { tier: string }) => ({
			planName: tier === "solo" ? "Solo" : "Startup",
			currency: "eur",
			dueTodayMinor: tier === "solo" ? 1_500 : 6_900,
			lines: [
				{ kind: "plan", quantity: 1, amountMinor: tier === "solo" ? 0 : 4_900 },
				...(tier === "solo"
					? []
					: [{ kind: "builder_seat", quantity: 2, amountMinor: 2_000 }]),
				{ kind: "active_agent", quantity: 1, amountMinor: 1_500 },
			],
			activeAgents: ["My Tedi"],
			payAsYouGo: true,
		})),
	}),
);
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.mock("@/lib/api", () => ({
	osApi: {
		billing: {
			createCheckout,
			createPortal,
			listPlans,
			previewCheckout,
			getPaymentDetails: vi
				.fn()
				.mockResolvedValue({ email: null, method: null }),
		},
	},
}));

it("keeps the full sample spend and unpriced calls when paging the ledger", () => {
	const read = (
		method: "getBillingLedger" | "getCostDrilldown",
		limit?: number,
	) => {
		const response = handleLocalRpc(`/api/rpc/orgUsage/${method}`, "POST", {
			json: { organizationId: ORG_ID, period: "7d", limit },
		});
		expect(response?.status).toBe(200);
		return (response?.body as { json: unknown }).json;
	};
	const full = read("getBillingLedger") as BillingLedgerOutput;
	const first = read("getBillingLedger", 1) as BillingLedgerOutput;
	const summary = read("getCostDrilldown") as CostDrilldownOutput;
	expect(first.rows).toEqual(full.rows.slice(0, 1));
	expect(first.pagination).toMatchObject({
		totalRows: full.rows.length,
		returnedRows: 1,
		hasMore: true,
	});
	expect(first.totals).toEqual(summary.totals);
	expect(first.totals.estimatedCostUsd).toBeNull();
	expect(full.rows.some((row) => row.estimatedCostUsd === null)).toBe(true);
	expect(first.totals.knownSubtotalUsd).toBeCloseTo(
		full.rows.reduce((sum, row) => sum + (row.estimatedCostUsd ?? 0), 0),
	);
});

function overview(): BillingOverview {
	const value = (
		handleLocalRpc("/api/rpc/billing/getOverview", "POST", { json: {} })!
			.body as { json: BillingOverview }
	).json;
	return { ...value, account: { ...value.account, hasStripeCustomer: true } };
}

/** Billing with no credits left, as an owner sees it on Overview and Plan. */
function outOfCredits(
	status: BillingOverview["account"]["status"],
	includedCredits: number,
	credits: Partial<BillingOverview["credits"]> = {},
) {
	const value = overview();
	value.account = { ...value.account, status, hasPaidPlan: status !== "trial" };
	value.plan = { ...value.plan, name: "Startup", includedCredits };
	value.credits = {
		...value.credits,
		includedCredits,
		usedCredits: includedCredits,
		remainingIncludedCredits: 0,
		topUpCredits: 0,
		notices: [
			{ threshold: 80, reachedAt: value.credits.periodStart },
			{ threshold: 100, reachedAt: value.credits.periodStart },
		],
		payAsYouGo: { enabled: false, monthlyCapMicros: null, spentMicros: 0 },
		...credits,
	};
	const client = new QueryClient();
	const page = document.createElement("div");
	page.innerHTML = renderToStaticMarkup(
		<QueryClientProvider client={client}>
			<section>
				<BillingCreditUsage overview={value} onAddCredits={() => {}} />
			</section>
			<section>
				<SubscriptionSection overview={value} onAddCredits={() => {}} />
			</section>
		</QueryClientProvider>,
	);
	client.clear();
	return [...page.children].map((section) => ({
		text: section.textContent,
		alert: section.querySelector("[data-credit-notice]")?.textContent ?? null,
	}));
}

it.each([
	["past_due", "subscription_inactive"],
	["trial", "billing_period_inactive"],
] as const)(
	"offers no credits to use now while a %s account cannot spend them",
	(status, blockingReason) => {
		const value = overview();
		value.account = { ...value.account, status };
		value.credits = { ...value.credits, topUpCredits: 400 };
		value.admission = {
			available: false,
			blockingReason,
			unblockAction: "manage_payment",
		};
		const page = document.createElement("div");
		page.innerHTML = renderToStaticMarkup(
			<BillingCreditUsage overview={value} onAddCredits={() => {}} />,
		);
		const available = page.querySelector("[data-credits-available]");
		expect(available?.textContent).toMatch(/Available to use now0 credits/);
	},
);

describe("a plan out of credits", () => {
	it("identifies the part of recent usage that can still change", () => {
		const [usage] = outOfCredits("trial", 100, {
			usedCredits: 95,
			remainingIncludedCredits: 5,
			estimatedAiCredits: 10,
		});
		expect(usage!.text).toContain("estimate of 10 credits");
		expect(
			outOfCredits("trial", 100, { estimatedAiCredits: 0 })[0]!.text,
		).not.toContain("estimate of");
	});
	it("shows how to continue on a paid plan without included credits, and promises no renewal", () => {
		for (const { alert } of outOfCredits("active", 0)) {
			expect(alert).toContain("Startup plan includes no AI credits");
			expect(alert).toContain("buy a credit pack, turn on pay-as-you-go");
			expect(alert).toContain("your organization's own API key");
			expect(alert).toContain("Buy credits");
			expect(alert).not.toContain("renew");
		}
		const [usage] = outOfCredits("active", 0);
		expect(usage!.text).toContain("None included in your plan");
		expect(usage!.text).not.toContain("Renews");
	});

	it("names a reached pay-as-you-go limit and when it starts again, and its 80% notice", () => {
		const payAsYouGo = { enabled: true, monthlyCapMicros: 1_000_000 };
		for (const { alert } of outOfCredits("active", 0, {
			periodEnd: "2099-01-27T00:00:00.000Z",
			payAsYouGo: { ...payAsYouGo, spentMicros: 1_000_000 },
		})) {
			expect(alert).toContain("pay-as-you-go limit of €1 is reached");
			expect(alert).toContain("starts again on January 27, 2099");
			expect(alert).not.toContain("turn on pay-as-you-go");
		}
		const [usage] = outOfCredits("active", 0, {
			notices: [{ threshold: 80, reachedAt: "2026-12-27T00:00:00.000Z" }],
			payAsYouGo: { ...payAsYouGo, spentMicros: 800_000 },
			replyCredits: null,
		});
		expect(usage!.alert).toBe("80% of the €1 pay-as-you-go limit is used");
	});

	it("stays quiet on such a plan while pack credits are left", () => {
		for (const { alert } of outOfCredits("active", 0, { topUpCredits: 400 }))
			expect(alert).toBeNull();
	});

	it("keeps the renewal date for a plan that includes credits, but not for a trial", () => {
		for (const { alert } of outOfCredits("active", 500))
			expect(alert).toMatch(/until your included credits renew on \w+ \d+/);
		for (const { alert } of outOfCredits("trial", 100)) {
			expect(alert).toContain("Trial credits do not renew");
			expect(alert).toContain("Compare plans");
		}
	});

	it("shows the last reply's threshold without suggesting a new chat or a plan alone", () => {
		for (const { alert } of outOfCredits("trial", 100, {
			remainingIncludedCredits: 6,
			replyCredits: 10,
		})) {
			expect(alert).toContain(
				"needed at least 10 credits to start, and 6 credits are left",
			);
			expect(alert).not.toMatch(/new chat|to continue, choose a plan/i);
			expect(alert).toContain(
				"Unused trial credits end when a paid plan starts",
			);
			expect(alert).toContain("still needs one of these");
		}
	});
});

describe("a subscription that ends", () => {
	const sections = (value: BillingOverview) => {
		const client = new QueryClient();
		const page = document.createElement("div");
		page.innerHTML = renderToStaticMarkup(
			<QueryClientProvider client={client}>
				<section>
					<BillingCreditUsage overview={value} onAddCredits={() => {}} />
				</section>
				<section>
					<SubscriptionSection overview={value} onAddCredits={() => {}} />
				</section>
			</QueryClientProvider>,
		);
		client.clear();
		return [...page.children].map((section) => section.textContent ?? "");
	};

	it("says after the end what stopped, what stays, and offers no free credits", () => {
		const value = overview();
		value.account = {
			...value.account,
			status: "cancelled",
			billingMode: "stripe",
			hasPaidPlan: false,
		};
		value.plan = {
			...value.plan,
			key: "starter",
			name: "Starter",
			priceMicros: 0,
			includedCredits: 0,
		};
		value.credits = {
			...value.credits,
			includedCredits: 0,
			remainingIncludedCredits: 0,
			setAsideCredits: 0,
			topUpCredits: 400,
		};
		const [usage, plan] = sections(value);
		for (const text of [usage, plan]) {
			expect(text).toContain("Your plan has ended");
			expect(text).toContain(
				"Stopped until you choose a plan: AI chat, tool runs",
			);
			expect(text).toContain("Still works, with no end date: signing in");
			expect(text).toContain("Trial credits are given once");
			expect(text).toContain("You keep 400 credits from credit packs");
			expect(text).not.toContain("included each month");
			expect(text).not.toContain("Period ends");
			expect(text).not.toContain("Buy credits");
		}
		expect(plan).toContain("No plan");
		expect(plan).not.toContain("Free");
	});

	it("says before the end until when the plan works, instead of a renewal", () => {
		const value = overview();
		value.account = {
			...value.account,
			status: "active",
			billingMode: "stripe",
			hasPaidPlan: true,
			periodEnd: "2099-01-27T00:00:00.000Z",
			accessEndsAt: "2099-01-27T00:00:00.000Z",
		};
		value.credits = {
			...value.credits,
			periodEnd: "2099-01-27T00:00:00.000Z",
		};
		const [usage, plan] = sections(value);
		expect(usage).toContain("Ends January 27, 2099");
		expect(plan).toContain("Ends January 27");
		expect(plan).toContain("The plan works until that date");
		expect(plan).toContain("these stop until you choose a plan: AI chat");
		expect(plan).toContain("These keep working, with no end date");
		for (const text of [usage, plan]) expect(text).not.toContain("Renews");
	});
});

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
					(label) =>
						label.textContent ===
						(status === "trial" ? "Left from trial" : "Left from plan"),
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

	it("shows plan prices and blocks Solo before the AI dialog while Startup can continue to checkout", async () => {
		listPlans.mockResolvedValue(CREDIT_PLANS);
		createCheckout.mockImplementation(() => new Promise(() => {}));
		const value = overview();
		value.account = {
			...value.account,
			status: "cancelled",
			hasPaidPlan: false,
		};
		value.builderCount = 2;
		value.agents.activeCount = 4;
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

			// Every plan on sale says, before the choice, that it has no credits.
			expect(text?.match(/No AI credits included/g)).toHaveLength(
				CREDIT_PLANS.length,
			);

			const planButtons = [...container.querySelectorAll("button")].filter(
				(button) => button.textContent?.startsWith("Choose "),
			);
			expect(planButtons.map((button) => button.textContent)).toEqual([
				"Choose Solo",
				"Choose Startup",
				"Choose Agency",
			]);
			const [solo, startup, agency] = planButtons;
			expect(solo!.parentElement?.textContent).toContain(
				"Your organization has 2 builders; Solo allows up to 1.",
			);
			expect(solo!.parentElement?.textContent).toContain(
				"Your organization has 4 active agents this billing period; Solo allows up to 3.",
			);
			expect(solo!.disabled).toBe(true);
			expect(startup!.disabled).toBe(false);
			expect(agency!.disabled).toBe(false);
			await act(async () => solo!.click());
			expect(document.querySelector('[role="dialog"]')).toBeNull();
			// One question comes before Stripe, prefilled with EUR 50.
			await act(async () => startup!.click());
			expect(createCheckout).not.toHaveBeenCalled();
			const dialog = () =>
				document.querySelector<HTMLElement>('[role="dialog"]')!;
			const limit = () =>
				dialog().querySelector<HTMLInputElement>("#plan-ai-limit");
			const press = (label: string) =>
				act(async () =>
					[...dialog().querySelectorAll("button")]
						.find((button) => button.textContent === label)!
						.click(),
				);
			expect(limit()?.value).toBe("50");
			expect(dialog().textContent).toContain("€0.01 per credit");
			// The amount comes from the server's Checkout preview, not this screen.
			await vi.waitFor(async () => {
				await act(async () => {});
				expect(dialog().textContent).toContain(
					"Due today: €69.00 for the Startup plan, 2 builders, and 1 active agent (My Tedi). AI use is charged on top, up to your limit.",
				);
			});
			expect(previewCheckout.mock.calls[0]?.[0]).toEqual({ tier: "startup" });
			await press("Continue to payment");
			expect(createCheckout).toHaveBeenLastCalledWith({
				tier: "startup",
				payAsYouGoMonthlyCapMicros: 50_000_000,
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

	it("sends an explicit no when the owner does not want AI charged to the plan", async () => {
		const onContinue = vi.fn();
		const container = document.createElement("div");
		const root = createRoot(container);
		const client = new QueryClient();
		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={client}>
						<PlanAiLimitDialog
							tier="solo"
							plan={CREDIT_PLANS[0]!}
							trial
							pending={false}
							error={null}
							onContinue={onContinue}
							onClose={() => {}}
						/>
					</QueryClientProvider>,
				);
			});
			const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
			const choices = dialog.querySelectorAll<HTMLElement>('[role="radio"]');
			await act(async () => choices[1]!.click());
			expect(dialog.querySelector("#plan-ai-limit")).toBeNull();
			expect(dialog.textContent).toContain("This plan includes no AI credits");
			expect(dialog.textContent).toContain(
				"Unused trial credits end when your plan starts",
			);
			expect(dialog.textContent).toContain(
				"paying for this plan won’t restart AI replies by itself",
			);
			expect(dialog.textContent).toContain(
				"enough credit pack credits or your own AI provider",
			);
			await vi.waitFor(async () => {
				await act(async () => {});
				expect(dialog.textContent).toContain(
					"Due today: €15.00 for 1 active agent (My Tedi). AI use is not charged to this plan.",
				);
			});
			await act(async () =>
				dialog.querySelector<HTMLElement>('[type="submit"]')!.click(),
			);
			expect(onContinue).toHaveBeenCalledWith(null);
		} finally {
			await act(async () => root.unmount());
			client.clear();
		}
	});
});
