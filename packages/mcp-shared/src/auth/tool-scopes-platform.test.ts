import { describe, expect, it } from "vite-plus/test";
import { resolveMcpToolNamespace } from "./tool-namespaces";
import { resolveMcpToolRequiredScopes } from "./tool-scopes";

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

	it.each([
		["audit_provider_settings", "connections/auditProviderSettings"],
		["audit_descope_drift", "descopeAih/auditDrift"],
		["evaluate_ledger_model", "workAgentSessions/evaluateLedgerModel"],
	])("keeps %s behind its API's platform guard", (toolId, endpoint) => {
		for (const namespace of ["tedix", endpoint.split("/")[0]!])
			expect(
				resolveMcpToolRequiredScopes(
					{
						toolId: `tedix__${toolId}`,
						toolTypeId: "rpc",
						config: { endpoint, transport: "rpc" },
						annotations: { readOnlyHint: true },
					},
					namespace,
					{ toolScopes: { tedis: ["mcp:tedis.read"] } },
				),
			).toEqual(["platform:admin"]);
	});
});
