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

	it("keeps the usage reset on organization settings authority, not platform admin", () => {
		expect(
			resolve("reset_credit_usage", {
				readOnlyHint: false,
				destructiveHint: true,
			}),
		).toEqual(["mcp:settings.admin"]);
	});

	it("keeps credit grants and overrides on the platform-admin fallback", () => {
		for (const tool of ["grant_top_up_credits", "set_account_credits"])
			expect(resolve(tool, { readOnlyHint: false })).toEqual([
				"platform:admin",
			]);
	});
});
