import { resolveMcpToolNamespace } from "@tedix/mcp-shared/auth/tool-namespaces";
import { resolveMcpToolRequiredScopes } from "@tedix/mcp-shared/auth/tool-scopes";
import { readBoundedJson } from "@tedix/mcp-shared/transport-body";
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
		// [security] A JSON-RPC array previously returned `undefined` here, which
		// resolves no required scopes and skips the request-level gate entirely.
		// It was unreachable only because `StatelessMcpTransport` rejects arrays
		// with -32600 before dispatch — i.e. it failed closed by ordering, not by
		// design, and the sibling policy-mode path (`readJsonRpcEnvelope`) already
		// unwraps single-item batches correctly. Resolve the UNION across every
		// entry instead, so the two idioms agree on the same input and this stays
		// fail-closed no matter what the transport admits later.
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
