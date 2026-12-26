import {
	DOCS_TOOL_SCOPES,
	type DocsToolName,
} from "@tedix/api-contract/contracts/docs-tool-scopes";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { normalizeCallerIdentity } from "./caller-identity-resolution";
import type { ToolExecutionContext } from "./handler-types";
import type { McpTransportEndpoint } from "./mcp-transport-endpoint";
import type { ResolvedOrgToolGateway } from "./tool-gateway";

export function applyPlatformServiceAuthHeaders(
	headers: Record<string, string>,
	ctx: ToolExecutionContext<ToolConfig>,
	serviceBinding: NonNullable<McpTransportEndpoint["serviceBinding"]>,
	mcpToolName: string,
	platformToken: string,
): void {
	const { callerIdentity, bearerToken, env } = ctx;
	const isCms = serviceBinding === env.CMS;
	headers.Authorization = `Bearer ${platformToken}`;
	if (
		isCms &&
		(callerIdentity?.scopes?.includes("mcp:content.admin") ||
			(callerIdentity?.scopes?.includes("mcp:content.write") &&
				callerIdentity?.scopes?.includes("mcp:settings.admin")))
	) {
		// CMS trusts this edge-resolved capability only on its
		// PLATFORM_SERVICE_TOKEN path, after tenant routing is authorized.
		headers["X-Tedix-Cms-Maintenance-Authorized"] = "true";
	}
	if (
		serviceBinding === env.DOCS &&
		Object.hasOwn(DOCS_TOOL_SCOPES, mcpToolName)
	) {
		const delegatedScope = DOCS_TOOL_SCOPES[mcpToolName as DocsToolName];
		if (delegatedScope) {
			headers["X-Tedix-Delegated-Scope"] = delegatedScope;
		}
	}
	// Forward the user's original JWT so the upstream service can proxy
	// authenticated calls to third-party services (e.g., CMS User Workers).
	if (
		bearerToken &&
		(callerIdentity?.authType === "oauth" ||
			callerIdentity?.authType === "user" ||
			// Docs verifies forwarded bearers as user JWTs. Its service binding
			// already carries the verified agent, session and delegated scope.
			(callerIdentity?.authType === "external_agent" &&
				serviceBinding !== env.DOCS) ||
			(isCms &&
				callerIdentity?.authType === "service" &&
				callerIdentity.kernel === true &&
				callerIdentity.scopes?.includes("connections.execute")))
	) {
		headers["X-Forwarded-Authorization"] = `Bearer ${bearerToken}`;
	}
	if (callerIdentity) {
		const actor = normalizeCallerIdentity(callerIdentity);
		headers["X-Tedix-Actor-Type"] = actor.actorType;
		headers["X-Tedix-Actor-Id"] = actor.actorId;
		if (
			isCms &&
			callerIdentity.authType === "tedi" &&
			callerIdentity.tediId &&
			actor.actorType === "tedi" &&
			actor.actorId === callerIdentity.tediId
		) {
			// Carry the edge-resolved capability profile, as on MCP→API.
			// CMS reads these only after verifying PLATFORM_SERVICE_TOKEN.
			headers["X-Tedix-Tedi-Id"] = callerIdentity.tediId;
			headers["X-Tedix-Tedi-Scopes"] = (callerIdentity.scopes ?? []).join(" ");
		}
		if (actor.externalAgentSessionId) {
			headers["X-Tedix-Agent-Session-Id"] = actor.externalAgentSessionId;
		}
	}
}

export function applyToolGatewayAuthHeader(
	headers: Record<string, string>,
	toolGateway: ResolvedOrgToolGateway,
): void {
	// Only the policy-declared credential may reach the org gateway — any
	// header another path staged under the same name is replaced, never
	// merged into a comma-joined value.
	for (const key of Object.keys(headers))
		if (key.toLowerCase() === toolGateway.authHeader) delete headers[key];
	headers[toolGateway.authHeader] =
		toolGateway.authHeader === "authorization"
			? `Bearer ${toolGateway.credential}`
			: toolGateway.credential;
}
