/**
 * Reviewed RPC endpoints resolve inside aggregate namespaces (`tedix_unified`)
 * instead of failing closed, while unreviewed endpoints still fail closed.
 */

import { describe, expect, it } from "vite-plus/test";
import { REVIEWED_RPC_ENDPOINT_SCOPES } from "./reviewed-rpc-endpoint-scopes";
import { resolveMcpToolRequiredScopes } from "./tool-scopes";

function resolve(
	endpoint: string,
	annotations: Record<string, boolean> = { readOnlyHint: true },
): string[] {
	return resolveMcpToolRequiredScopes(
		{
			toolId: "tedix_unified__reviewed_tool",
			toolTypeId: "rpc",
			authRequired: true,
			config: { endpoint },
			annotations,
		},
		"tedix_unified",
		{ enforcePolicies: false, authMode: "authenticated" },
		{ fallbackOnAuthenticatedAuthMode: true },
	);
}

describe("reviewed RPC endpoint scopes", () => {
	it("locks decrypted secret reads to platform admins in every namespace", () => {
		for (const [toolId, endpoint, namespace] of [
			["get_secrets", "secrets/get", "secrets"],
			["get_app_secrets", "appSecrets/get", "app"],
			["tedix_unified__get_secrets", "secrets/get", "tedix_unified"],
		] as const) {
			expect(
				resolveMcpToolRequiredScopes(
					{
						toolId,
						toolTypeId: "rpc",
						authRequired: true,
						config: { endpoint },
						annotations: { readOnlyHint: true },
					},
					namespace,
					{ enforcePolicies: false, authMode: "authenticated" },
					{ fallbackOnAuthenticatedAuthMode: true },
				),
			).toEqual(["platform:admin"]);
		}
	});

	it("raises destructive calls to the admin tier", () => {
		expect(resolve("tedis/list")).toEqual(["mcp:tedis.read"]);
		expect(resolve("tedis/delete", { destructiveHint: true })).toEqual([
			"mcp:tedis.admin",
		]);
	});

	it("still fails closed for unreviewed endpoints", () => {
		expect(() => resolve("tedis/unreviewedOperation")).toThrow(
			/Missing MCP capability mapping/,
		);
	});

	it("reads each scope from the contract route's mcp block", () => {
		expect(REVIEWED_RPC_ENDPOINT_SCOPES["workItems/getMany"]).toBe(
			"mcp:work.read",
		);
		// A platform or service route with no scope of its own is platform:admin.
		expect(REVIEWED_RPC_ENDPOINT_SCOPES["osTenant/resolve"]).toBe(
			"platform:admin",
		);
		expect(REVIEWED_RPC_ENDPOINT_SCOPES["tedis/unreviewedOperation"]).toBe(
			undefined,
		);
	});
});
