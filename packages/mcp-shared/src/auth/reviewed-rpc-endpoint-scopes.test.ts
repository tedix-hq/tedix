/**
 * Reviewed RPC endpoints resolve inside aggregate namespaces (`tedix_unified`)
 * instead of failing closed, while unreviewed endpoints still fail closed.
 */

import { describe, expect, it } from "vite-plus/test";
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

	it("requires platform admin for a service route without an explicit scope", () => {
		expect(resolve("osTenant/resolve")).toEqual(["platform:admin"]);
	});
});
