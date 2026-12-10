import { describe, expect, it } from "vite-plus/test";
import {
	resolveMcpToolNamespace,
	resolveMcpToolRequiredScopes,
} from "./tool-scopes";

describe("platform control-plane tool scopes", () => {
	it("keeps an unreviewed organization RPC behind platform authority", () => {
		const tool = {
			toolId: "get_unmapped_org_setting",
			toolTypeId: "rpc",
			config: { endpoint: "organizations/getUnmappedOrgSetting" },
			authRequired: true,
		};
		expect(
			resolveMcpToolRequiredScopes(
				tool,
				resolveMcpToolNamespace(tool),
				undefined,
			),
		).toEqual(["platform:admin"]);
	});
});
