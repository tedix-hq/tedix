import { CONTRACT_MCP_ROUTES } from "@tedix/api-contract/generated/contract-mcp-routes";
import {
	mergedPlatformNamespace,
	PLATFORM_ADMIN_NAMESPACE,
	platformRouterRoot,
	routerRootNamespace,
} from "@tedix/api-contract/utils/platform-namespaces";
import type { ToolNamespaceShape } from "./tool-auth-shape";

/**
 * A Tedix RPC tool whose contract route is for platform operators
 * (`mcp.audience: "platform"`), mounted directly or through an aggregate.
 */
export function isPlatformAudienceTool(tool: ToolNamespaceShape): boolean {
	const config = tool.config;
	const endpoint = config?.endpoint;
	return (
		typeof endpoint === "string" &&
		(tool.toolTypeId === "rpc" || config?.transport === "rpc") &&
		CONTRACT_MCP_ROUTES.get(endpoint)?.audience === "platform"
	);
}

/**
 * Resolve the Code Mode/native namespace from persisted tool metadata.
 * Discovery, dispatch, scope preview, and Descope manifests share this logic.
 */
export function resolveMcpToolNamespace(
	tool: ToolNamespaceShape,
	namespaceOverrides?: Record<string, string>,
): string {
	// Staff tools share one namespace wherever they are mounted; neither an
	// aggregate prefix nor a tenant override moves them.
	if (isPlatformAudienceTool(tool)) return PLATFORM_ADMIN_NAMESPACE;
	const config = tool.config;
	const aggregateNamespace =
		typeof config?._aggregateNamespace === "string"
			? config._aggregateNamespace
			: undefined;
	if (aggregateNamespace) {
		const sanitized = aggregateNamespace.replace(/[^a-zA-Z0-9_]/g, "_");
		return namespaceOverrides?.[sanitized] ?? sanitized;
	}

	const endpoint =
		typeof config?.endpoint === "string" ? config.endpoint : undefined;
	const endpointPrefix = endpoint?.split("/")[0];
	if (endpointPrefix) {
		const root = routerRootNamespace(endpointPrefix);
		return (
			namespaceOverrides?.[endpointPrefix] ??
			namespaceOverrides?.[root] ??
			(platformRouterRoot(tool) === root ? mergedPlatformNamespace(root) : root)
		);
	}

	const toolIdPrefix = tool.toolId.includes("__")
		? tool.toolId.split("__")[0]
		: undefined;
	if (toolIdPrefix) {
		const sanitized = toolIdPrefix.replace(/[^a-zA-Z0-9_]/g, "_");
		return namespaceOverrides?.[toolIdPrefix] ?? sanitized;
	}

	if (tool.toolTypeId && tool.toolTypeId !== "rpc") return tool.toolTypeId;
	return "tools";
}

export function inferToolNamespace(toolId: string): string {
	if (toolId.includes("__")) return toolId.split("__")[0] ?? toolId;
	const root = toolId.split("_")[0];
	return root || toolId;
}
