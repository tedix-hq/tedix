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

	it.each(["billing", "tedix"])(
		"requires organization settings administration for the usage reset RPC in %s",
		(namespace) => {
			expect(
				resolveMcpToolRequiredScopes(
					{
						toolId: "tedix__reset_credit_usage",
						toolTypeId: "rpc",
						config: { endpoint: "billing/resetCreditUsage", transport: "rpc" },
						annotations: { readOnlyHint: false, destructiveHint: true },
					},
					namespace,
					tenantAggregateConfig,
				),
			).toEqual(["mcp:settings.admin"]);
		},
	);

	it("keeps credit grants and overrides on the platform-admin fallback", () => {
		for (const tool of ["grant_top_up_credits", "set_account_credits"])
			expect(resolve(tool, { readOnlyHint: false })).toEqual([
				"platform:admin",
			]);
	});
});
