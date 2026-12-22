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
		["tedix__audit_descope_drift", "descopeAih/auditDrift", "tedix"],
		["evaluate_ledger_model", "workAgentSessions/evaluateLedgerModel"],
	])(
		"keeps %s admin-only despite a read hint",
		(toolId, endpoint, mount?: string) => {
			const tool = {
				toolId,
				toolTypeId: "rpc",
				config: { endpoint, _aggregateNamespace: mount },
				annotations: { readOnlyHint: true },
			};
			expect(
				resolveMcpToolRequiredScopes(tool, resolveMcpToolNamespace(tool), {
					toolScopes: {},
				}),
			).toEqual(["platform:admin"]);
		},
	);
});
