import { toolToScope } from "@tedix/mcp-shared/auth/scopes";
import { resolveMcpToolNamespace } from "@tedix/mcp-shared/auth/tool-namespaces";
import { resolveMcpToolRequiredScopes } from "@tedix/mcp-shared/auth/tool-scopes";
import { readBoundedJson } from "@tedix/mcp-shared/transport-body";
import { extractMcpToolCallName } from "./mcp-request-inspection";
import {
	isNativeCatalogTool,
	NATIVE_CATALOG_REQUIRED_SCOPES,
} from "./mcp/native-catalog-tools";
import type { AppTool } from "./mcp/server-context";

/** Whether the authenticated caller must pass the resolved tools/call scope gate. */
export function shouldEnforceMcpToolScopes(authType: string | null): boolean {
	return (
		authType === "oauth" || authType === "tedi" || authType === "external_agent"
	);
}

/**
 * Extract required scopes for a single tools/call request using Descope policy
 * mode. The required scope is derived from the tool name with the mcp:<tool.name>
 * convention; JSON-RPC batches are rejected by the transport before dispatch.
 */
export async function extractPolicyRequiredScopes(
	request: Request,
	mcpConfig?: Record<string, unknown>,
): Promise<string[] | undefined> {
	const toolName = await extractMcpToolCallName(request);
	if (toolName) {
		if (toolName === "code" && mcpConfig?.codeMode === true) {
			// Code Mode authorizes each inner provider call with concrete
			// tool scopes. Requiring an outer mcp:code scope would make Descope
			// policies grant a synthetic scope that has no runtime meaning.
			return undefined;
		}
		return [toolToScope(toolName)];
	}

	return undefined;
}

/** Extract required scopes for a single tools/call request from MCP app config. */
export async function extractRequiredScopes(
	request: Request,
	toolScopes?: Record<string, string[]>,
	tools?: AppTool[],
	mcpConfig?: Record<string, unknown>,
): Promise<string[] | undefined> {
	if (!toolScopes && !tools?.length) return undefined;

	const contentType = request.headers.get("Content-Type") ?? "";
	if (request.method !== "POST" || !contentType.includes("application/json")) {
		return undefined;
	}

	try {
		const parsed = await readBoundedJson(request);
		// The transport rejects JSON-RPC batches before dispatch. Still resolve
		// the union here so an array cannot skip the configured-scope gate.
		const entries = Array.isArray(parsed) ? parsed : [parsed];
		const union = new Set<string>();
		for (const entry of entries) {
			for (const scope of resolveEntryRequiredScopes(
				entry,
				toolScopes,
				tools,
				mcpConfig,
			)) {
				union.add(scope);
			}
		}
		if (union.size > 0) return [...union];
	} catch {
		// Body parse failed
	}

	return undefined;
}

/** Required scopes for ONE JSON-RPC envelope entry. See `extractRequiredScopes`. */
function resolveEntryRequiredScopes(
	entry: unknown,
	toolScopes?: Record<string, string[]>,
	tools?: AppTool[],
	mcpConfig?: Record<string, unknown>,
): string[] {
	const body = entry as {
		method?: string;
		params?: { name?: string; arguments?: unknown };
	} | null;
	const toolName = body?.params?.name;
	if (body?.method !== "tools/call" || !toolName) return [];

	const tool = tools?.find((candidate) => candidate.toolId === toolName);
	if (tool && isNativeCatalogTool(tool))
		return [...NATIVE_CATALOG_REQUIRED_SCOPES];
	if (tool) {
		const namespaceOverrides = mcpConfig?.codeModeNamespaces as
			| Record<string, string>
			| undefined;
		return resolveMcpToolRequiredScopes(
			tool,
			resolveMcpToolNamespace(tool, namespaceOverrides),
			mcpConfig ?? { toolScopes },
			{
				fallbackOnAuthenticatedAuthMode: false,
				toolCall: { arguments: body.params?.arguments },
			},
		);
	}

	return toolScopes?.[toolName] ?? [];
}
