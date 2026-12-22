import { describe, expect, it } from "vite-plus/test";
import {
	authorizationNamespace,
	PLATFORM_NAMESPACE_MERGES,
} from "@tedix/api-contract/utils/platform-namespaces";
import { resolveMcpToolNamespace } from "./tool-namespaces";
import { resolveMcpToolRequiredScopes } from "./tool-scopes";

const rpcTool = (endpoint: string, toolId = "list_things") => ({
	toolId,
	toolTypeId: "rpc",
	config: { endpoint, transport: "rpc" },
});

describe("platform product namespaces", () => {
	it("separates staff and tenant operations on the same router", () => {
		expect(resolveMcpToolNamespace(rpcTool("tediEmail/listAddresses"))).toBe(
			"tedis",
		);
		expect(
			resolveMcpToolNamespace(rpcTool("tediEmail/listAddressRequests")),
		).toBe("platform");
	});

	it("never renames an app's own endpoint path", () => {
		const tool = {
			toolId: "list_things",
			toolTypeId: "external",
			config: { endpoint: "tool/list", transport: "external" },
		};
		expect(resolveMcpToolNamespace(tool)).toBe("tool");
	});

	it("keeps staff tools in platform with the scopes of their own namespace", () => {
		const direct = rpcTool("billing/grantTopUpCredits", "grant_top_up_credits");
		const mounted = {
			...direct,
			toolId: "acme_unified_tedix__grant_top_up_credits",
			config: { ...direct.config, _aggregateNamespace: "acme_unified_tedix" },
		};
		const config = {
			toolScopes: {
				billing: ["platform:admin"],
				acme_unified_tedix: ["mcp:settings.admin"],
				"*": ["mcp:apps.read"],
			},
		};
		for (const [tool, scope] of [
			[direct, "platform:admin"],
			[mounted, "mcp:settings.admin"],
		] as const) {
			expect(resolveMcpToolNamespace(tool, { billing: "money" })).toBe(
				"platform",
			);
			expect(resolveMcpToolRequiredScopes(tool, "platform", config)).toEqual([
				scope,
			]);
		}
	});

	it("uses the router scope for a merge and the tenant scope for an override", () => {
		const config = {
			toolScopes: { tedi: ["mcp:tedis.read"], mail: ["mcp:messaging.read"] },
		};
		const tool = rpcTool("tediEmail/listAddresses");
		expect(
			resolveMcpToolRequiredScopes(tool, resolveMcpToolNamespace(tool), config),
		).toEqual(["mcp:tedis.read"]);
		const override = resolveMcpToolNamespace(tool, { tedi: "mail" });
		expect(override).toBe("mail");
		expect(resolveMcpToolRequiredScopes(tool, override, config)).toEqual([
			"mcp:messaging.read",
		]);
	});

	it("keeps Work and merged namespaces stable when resolved again", () => {
		expect(resolveMcpToolNamespace(rpcTool("workItems/list"))).toBe("work");
		for (const target of new Set(Object.values(PLATFORM_NAMESPACE_MERGES))) {
			const tool = rpcTool(`${target}Router/list`);
			expect(resolveMcpToolNamespace(tool)).toBe(target);
		}
	});

	it("preserves router authorization and fallback scopes across namespace merges", () => {
		for (const [root, target] of Object.entries(PLATFORM_NAMESPACE_MERGES)) {
			const rootTool = rpcTool(`${root}Router/list`);
			expect(authorizationNamespace(rootTool, target)).toBe(root);
			const scopesFor = (namespace: string) => {
				try {
					return resolveMcpToolRequiredScopes(rootTool, namespace, undefined, {
						fallbackOnAuthenticatedAuthMode: true,
					});
				} catch (error) {
					if (
						error instanceof Error &&
						error.message.startsWith("Missing MCP capability mapping")
					)
						return null;
					throw error;
				}
			};
			expect(scopesFor(target)).toEqual(scopesFor(root));
		}
	});
});
