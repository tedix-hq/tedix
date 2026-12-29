import { expect, it, vi } from "vite-plus/test";
import { withCreditPrices } from "./model-credit-prices";

const mocks = vi.hoisted(() => ({ rates: vi.fn(), plan: vi.fn() }));
vi.mock("@tedix/db/queries/billing/provider-usage-prices", () => ({
	currentStartingModelRates: mocks.rates,
}));
vi.mock("@tedix/db/queries/billing/reservations", () => ({
	billingPlanStatement: mocks.plan,
}));

const rate = (modelId: string, input: number, output: number) => ({
	provider: "azure-openai",
	modelId,
	inputMicrousdPerMillion: input,
	outputMicrousdPerMillion: output,
});
const model = (modelId: string, payer?: "tenant") =>
	({
		ref: `azure-openai/${modelId}`,
		provider: "azure-openai",
		modelId,
		payer,
	}) as never;

it("prices only models with one published rate that Tedix credits pay for", async () => {
	mocks.plan.mockResolvedValue([
		{
			creditFx: {
				microUsdPerEur: 1_250_000,
				source: "ECB",
				asOf: "2026-12-01",
			},
		},
	]);
	mocks.rates.mockResolvedValue([
		rate("one", 2_000_000, 10_000_000),
		rate("two", 1_000_000, 5_000_000),
		rate("two", 3_000_000, 5_000_000),
	]);
	const priced = await withCreditPrices({} as never, "org", [
		model("one"),
		model("one", "tenant"),
		model("two"),
		model("none"),
	]);
	// $2 is EUR 1.60, doubled is EUR 3.20: 320 credits.
	expect(priced.map((entry) => entry.creditPrice)).toEqual([
		{ inputPerMillion: 320, outputPerMillion: 1600 },
		undefined,
		undefined,
		undefined,
	]);
});
