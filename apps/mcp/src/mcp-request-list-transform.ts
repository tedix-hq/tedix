import type { McpRequestEnvelope } from "./mcp-request-trace";
import { mcpToolsListResultTransform } from "./mcp-result-transform";
import type { CachedAppData } from "./mcp/app-context-cache";
import type { CallerIdentity } from "./mcp/caller-identity";
import { withReadDetail } from "./mcp/read-detail";

export function buildMcpRequestListTransform(
	cachedData: CachedAppData,
	request: Request,
	requestBody: Awaited<ReturnType<McpRequestEnvelope["readBody"]>>,
	deployment: CloudflareEnv["GIT_SHA"],
	callerIdentity: CallerIdentity | undefined,
) {
	const catalogVersionScope =
		requestBody?.method === "tools/list"
			? { deployment, scopes: callerIdentity?.scopes }
			: undefined;
	return mcpToolsListResultTransform(
		requestBody?.method === "tools/list"
			? cachedData.tools.map(withReadDetail)
			: cachedData.tools,
		cachedData.metadata?.mcpConfig as Record<string, unknown> | undefined,
		request.headers,
		catalogVersionScope,
	);
}
