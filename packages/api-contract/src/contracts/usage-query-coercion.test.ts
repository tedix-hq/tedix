import { describe, expect, it } from "vite-plus/test";
import { orgUsageContract } from "./org-usage";
import { tediUsageContract } from "./tedi-usage";

const organizationId = "00000000-0000-4000-8000-000000000001";

describe("usage REST query strings", () => {
	it("coerces billing-ledger limit and includeUnattributed", () => {
		const schema = orgUsageContract.getBillingLedger["~orpc"].inputSchemas[0]!;
		const result = schema.safeParse({
			organizationId,
			limit: "50",
			includeUnattributed: "false",
		});
		expect(result.success).toBe(true);
		if (result.success)
			expect(result.data).toMatchObject({
				limit: 50,
				includeUnattributed: false,
			});
		expect(schema.safeParse({ organizationId, limit: "1001" }).success).toBe(
			false,
		);
		expect(schema.safeParse({ organizationId, limit: "1.5" }).success).toBe(
			false,
		);
	});

	it("coerces cost-drilldown sessionLimit and includeUnattributed", () => {
		const schema = orgUsageContract.getCostDrilldown["~orpc"].inputSchemas[0]!;
		const result = schema.safeParse({
			organizationId,
			sessionLimit: "10",
			includeUnattributed: "true",
		});
		expect(result.success).toBe(true);
		if (result.success)
			expect(result.data).toMatchObject({
				sessionLimit: 10,
				includeUnattributed: true,
			});
		expect(
			schema.safeParse({ organizationId, includeUnattributed: "no" }).success,
		).toBe(false);
	});

	it("reads includeRecommendations=false as false", () => {
		const schema = tediUsageContract.getTediUsage["~orpc"].inputSchemas[0]!;
		const result = schema.safeParse({
			tediId: organizationId,
			includeRecommendations: "false",
		});
		expect(result.success).toBe(true);
		if (result.success)
			expect(result.data).toMatchObject({ includeRecommendations: false });
	});
});
