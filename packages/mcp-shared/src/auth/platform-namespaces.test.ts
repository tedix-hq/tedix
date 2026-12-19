import { ROUTERS } from "@tedix/api-contract/utils/contract-routers";
import { describe, expect, it } from "vite-plus/test";
import {
	authorizationNamespace,
	mergedPlatformNamespace,
	PLATFORM_NAMESPACE_MERGES,
	routerRootNamespace,
} from "@tedix/api-contract/utils/platform-namespaces";
import { resolveMcpToolNamespace } from "./tool-namespaces";
import { resolveMcpToolRequiredScopes } from "./tool-scopes";

const rpcTool = (endpoint: string, toolId = "list_things") => ({
	toolId,
	toolTypeId: "rpc",
	config: { endpoint, transport: "rpc" },
});

describe("platform product namespaces", () => {
	it("lists about twenty nouns with no singular/plural pairs", () => {
		const namespaces = new Set(
			Object.keys(ROUTERS).map((router) =>
				mergedPlatformNamespace(routerRootNamespace(router)),
			),
		);
		expect(namespaces.size).toBeLessThanOrEqual(24);
		for (const name of namespaces) {
			expect(namespaces.has(`${name}s`)).toBe(false);
		}
		for (const target of Object.values(PLATFORM_NAMESPACE_MERGES))
			expect(PLATFORM_NAMESPACE_MERGES[target]).toBeUndefined();
	});

	it.each([
		["tediEmail/listAddresses", "tedis"],
		["tediEmail/listAddressRequests", "platform"],
		["billing/grantTopUpCredits", "platform"],
		["tedis/list", "tedis"],
		["appTools/list", "apps"],
		["orgUsage/get", "organizations"],
		["organizationPurpose/get", "organizations"],
		["workItems/list", "work"],
		["mcpPayments/listAccounts", "mcp"],
	])("%s is in %s", (endpoint, namespace) => {
		expect(resolveMcpToolNamespace(rpcTool(endpoint))).toBe(namespace);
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
		const config = { toolScopes: { "*": ["mcp:apps.read"] } };
		for (const [tool, own] of [
			[direct, "billing"],
			[mounted, "acme_unified_tedix"],
		] as const) {
			expect(resolveMcpToolNamespace(tool, { billing: "money" })).toBe(
				"platform",
			);
			expect(resolveMcpToolRequiredScopes(tool, "platform", config)).toEqual(
				resolveMcpToolRequiredScopes(tool, own, config),
			);
		}
	});

	it("lets a tenant override win over the merge", () => {
		expect(
			resolveMcpToolNamespace(rpcTool("tediEmail/list"), { tedi: "mail" }),
		).toBe("mail");
	});

	it("keeps every platform tool's required scopes on the router root", () => {
		const config = { toolScopes: { tedi: ["mcp:tedis.read"] } };
		const tool = rpcTool("tediEmail/listAddresses");
		expect(
			resolveMcpToolRequiredScopes(tool, resolveMcpToolNamespace(tool), config),
		).toEqual(["mcp:tedis.read"]);
		expect(authorizationNamespace(tool, "mail")).toBe("mail");
		for (const [root, target] of Object.entries(PLATFORM_NAMESPACE_MERGES)) {
			const rootTool = rpcTool(`${root}Router/list`);
			expect(authorizationNamespace(rootTool, target)).toBe(root);
			const scopesFor = (namespace: string) => {
				try {
					return resolveMcpToolRequiredScopes(rootTool, namespace, undefined, {
						fallbackOnAuthenticatedAuthMode: true,
					});
				} catch (error) {
					return String(error);
				}
			};
			expect(scopesFor(target)).toEqual(scopesFor(root));
		}
	});
});
