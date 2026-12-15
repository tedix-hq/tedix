import { describe, expect, it } from "vite-plus/test";
import { resolveMcpToolRequiredScopes } from "./tool-scopes";

const tenantAggregateConfig = {
	enforcePolicies: false,
	authMode: "authenticated",
	toolScopes: { tedis: ["mcp:tedis.read"] },
};

function resolve(
	toolId: string,
	annotations: { readOnlyHint?: boolean; destructiveHint?: boolean },
): string[] {
	return resolveMcpToolRequiredScopes(
		{
			toolId: `tedix__${toolId}`,
			authRequired: false,
			visibility: "public",
			annotations,
		},
		"billing",
		tenantAggregateConfig,
		{ fallbackOnAuthenticatedAuthMode: true },
	);
}

describe("own-organization billing scope resolution", () => {
	it("routes daily usage under the existing billing read grant", () => {
		for (const namespace of ["billing", "tedix"]) {
			expect(
				resolveMcpToolRequiredScopes(
					{
						toolId: "tedix__get_daily_usage",
						toolTypeId: "rpc",
						config: { endpoint: "billing/getDailyUsage", transport: "rpc" },
						annotations: { readOnlyHint: true },
					},
					namespace,
					tenantAggregateConfig,
				),
			).toEqual(["mcp:billing.read"]);
		}
	});

	it.each([
		["billing", "reset_credit_usage", "resetCreditUsage", "mcp:settings.admin"],
		["tedix", "reset_credit_usage", "resetCreditUsage", "mcp:settings.admin"],
		["billing", "use_usage_reset", "useUsageReset", "mcp:settings.admin"],
		["tedix", "use_usage_reset", "useUsageReset", "mcp:settings.admin"],
		["tedix", "list_usage_resets", "listUsageResets", "mcp:billing.read"],
		["tedix", "grant_usage_reset", "grantUsageReset", "platform:admin"],
		["billing", "set_pay_as_you_go", "setPayAsYouGo", "mcp:settings.admin"],
		["tedix", "set_pay_as_you_go", "setPayAsYouGo", "mcp:settings.admin"],
		["billing", "set_credit_caps", "setCreditCaps", "mcp:settings.admin"],
		["tedix", "list_top_up_packs", "listTopUpPacks", "mcp:billing.read"],
		[
			"tedix",
			"list_historical_exposures",
			"listHistoricalExposures",
			"mcp:settings.admin",
		],
	])("scopes %s %s", (namespace, toolId, endpoint, scope) => {
		expect(
			resolveMcpToolRequiredScopes(
				{
					toolId: `tedix__${toolId}`,
					toolTypeId: "rpc",
					config: { endpoint: `billing/${endpoint}`, transport: "rpc" },
					annotations: {
						readOnlyHint: toolId.startsWith("list_"),
						destructiveHint: false,
					},
				},
				namespace,
				tenantAggregateConfig,
			),
		).toEqual([scope]);
	});

	it("keeps credit grants and overrides on the platform-admin fallback", () => {
		for (const tool of ["grant_top_up_credits", "set_account_credits"])
			expect(resolve(tool, { readOnlyHint: false })).toEqual([
				"platform:admin",
			]);
	});
});
