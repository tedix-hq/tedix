import { afterEach, expect, it, vi } from "vite-plus/test";
import type { CloudflareDailyCost } from "@tedix/db/queries/billing/cloudflare-costs";
import { readCloudflareUsageReport } from "./cloudflare-usage-report";

const { storedCosts, chargedCredits } = vi.hoisted(() => ({
	storedCosts: vi.fn<() => Promise<CloudflareDailyCost[]>>(),
	chargedCredits: vi.fn(async () => 1_450),
}));
vi.mock("@tedix/db/queries/billing/cloudflare-costs", () => ({
	listCloudflareDailyCosts: storedCosts,
	listCloudflareWorkersAiReconciliations: async () => [],
	sumCloudflareWorkersAiCredits: chargedCredits,
}));
vi.mock("@tedix/db/queries/billing/platform-cost-margin", () => ({
	latestCreditFx: async () => ({ microUsdPerEur: 1_100_000 }),
}));
vi.mock("./fleet-authority", () => ({ resolveFleetAuthorityDb: () => ({}) }));

afterEach(() => vi.unstubAllGlobals());

it.each([31.1, 0])(
	"reports a late provider update of $%s using the UTC charge day and eligible startup-credit spend",
	async (lastDayCost) => {
		const env = {
			CF_ACCOUNT_ID: "test-account",
			CF_BILLING_TOKEN: "test-token",
		};
		const window = { from: "2026-11-27T12:00:00Z", to: "2026-12-04T12:00:00Z" };
		const days = [
			"2026-11-27",
			"2026-11-28",
			"2026-11-29",
			"2026-11-30",
			"2026-12-01",
			"2026-12-02",
			"2026-12-03",
		];
		const row = (
			day: string,
			cost: number,
			service = "D1 writes",
			family = "D1",
		) => ({
			BillingCurrency: "USD",
			BillingPeriodStart: "2026-11-05T00:00:00Z",
			ChargePeriodStart: `${day}T00:00:00Z`,
			ChargePeriodEnd: `${day}T23:59:59Z`,
			ServiceFamilyName: family,
			ServiceName: service,
			BilledCost: cost,
		});
		storedCosts.mockResolvedValue([
			{
				accountId: env.CF_ACCOUNT_ID,
				day: "2026-12-03",
				service: "D1 writes",
				costMicros: 0,
				consumedQuantity: null,
				consumedUnit: null,
				fetchedAt: "2026-12-04T02:19:00Z",
			},
		]);
		const rtn = (day: string, cost: number) => ({
			...row(day, cost, "Regular Twitch Neurons (RTN)", "Workers AI"),
			ConsumedUnit: "",
			ConsumedQuantity: 12_500,
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) =>
				Response.json({
					success: true,
					result: url.includes("/billing/credits")
						? {
								currency: "USD",
								has_record: true,
								confirmed_balance_cents: 1_000_000,
								original_amount_cents: 1_000_000,
								valid_from: "2026-11-28T00:00:00Z",
							}
						: [
								...days.map((day, i) =>
									row(day, i === 6 ? lastDayCost : i === 1 ? 0 : 10),
								),
								rtn("2026-11-30", 4),
								rtn("2026-12-01", 5),
								row("2026-12-02", 7, "AI Gateway", "AI Gateway"),
								{
									...row("2026-11-04", 99),
									BillingPeriodStart: "2026-10-05T00:00:00Z",
								},
							],
				}),
			),
		);

		const report = await readCloudflareUsageReport(env, window);
		expect(report?.rows).toContainEqual({
			day: "2026-11-28",
			service: "D1 writes",
			costMicros: 0,
		});
		expect(report?.balance).toEqual({
			originalCents: 1_000_000,
			remainingCents: 1_000_000,
			estimatedRemainingCents:
				1_000_000 - (4_400 + Math.round(lastDayCost * 100)),
		});
		if (lastDayCost === 0) {
			expect(report?.incompleteDays).toEqual(["2026-12-03"]);
			expect(report?.rows.some((entry) => entry.day === "2026-12-03")).toBe(
				false,
			);
			expect(report?.recentDailyCostMicros).toBeNull();
			return;
		}
		expect(report?.incompleteDays).toEqual([]);
		expect(report?.rows).toContainEqual({
			day: "2026-12-03",
			service: "D1 writes",
			costMicros: 31_100_000,
		});
		expect(report?.recentDailyCostMicros).toBe(97_100_000 / 7);
		expect(report?.workersAi).toMatchObject({
			billedMicros: 9_000_000,
			chargedCredits: 1_450,
			neurons: 25_000,
			expectedCredits: expect.any(Number),
		});
		expect(chargedCredits).toHaveBeenLastCalledWith(
			{},
			"2026-11-27T00:00:00.000Z",
			"2026-12-04T00:00:00.000Z",
		);
	},
);
