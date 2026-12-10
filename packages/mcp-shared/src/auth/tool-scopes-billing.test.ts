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
	it("keeps credit grants and overrides on the platform-admin fallback", () => {
		for (const tool of ["grant_top_up_credits", "set_account_credits"])
			expect(resolve(tool, { readOnlyHint: false })).toEqual([
				"platform:admin",
			]);
	});
});
