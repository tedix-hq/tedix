import { expect, it } from "vite-plus/test";
import { aggregateModelCosts, aggregateSourceCosts } from "./tedi-usage";

type Rows = Parameters<typeof aggregateModelCosts>[0];

const evidence = (micros: number) => ({ providerEstimatedCostMicros: micros });

const row = (micros: number): Rows[number] =>
	({
		model: "model-a",
		provider: "provider-a",
		providerResource: "resource-a",
		providerBaseUrl: null,
		deployment: null,
		source: "gateway",
		sessionType: "chat",
		inputTokens: 10,
		outputTokens: 10,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		totalTokens: 20,
		estimatedCostUsd: null,
		costBasis: "unknown",
		dataQuality: "quarantined",
		providerCostEvidence: evidence(micros),
		sourceRetired: false,
		sessionCount: 1,
	}) as unknown as Rows[number];

it("prices a single reviewed-estimate row like a multi-row group", () => {
	const single = [row(500_000)];
	const double = [row(250_000), row(250_000)];

	expect(aggregateModelCosts(single)[0]?.estimatedCostUsd).toBe(0.5);
	expect(aggregateSourceCosts(single)[0]?.totalCostUsd).toBe(0.5);
	expect(aggregateModelCosts(double)[0]?.estimatedCostUsd).toBe(0.5);
	expect(aggregateSourceCosts(double)[0]?.totalCostUsd).toBe(0.5);
});

it("leaves a single unpriced row without a cost", () => {
	const unpriced = {
		...row(0),
		providerCostEvidence: null,
		estimatedCostUsd: 1,
		dataQuality: "ok",
	} as unknown as Rows[number];

	expect(aggregateModelCosts([unpriced])[0]?.estimatedCostUsd).toBeNull();
	expect(aggregateSourceCosts([unpriced])[0]?.totalCostUsd).toBeNull();
});
