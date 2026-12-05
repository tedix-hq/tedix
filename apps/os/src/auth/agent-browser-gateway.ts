import {
	serviceBindingFetch,
	type FetcherLike,
} from "@tedix/api-client/internal";
import { decodeTokenUnsafe } from "@tedix/auth/jwt";
import { buildSurfaceUrl } from "@tedix/tenant-directory";
import { mcpCall } from "../widgets/proxy";

export interface AgentBrowserGateway {
	service: FetcherLike;
	tenantSlug: string;
	organizationId: string;
}

export function agentBrowserClaims(authorization: string) {
	const token = /^Bearer ([A-Za-z0-9_.-]{1,8192})$/i.exec(authorization)?.[1];
	const claims = token ? decodeTokenUnsafe(token) : null;
	if (
		claims?.iss !== "tedix:token-exchange" ||
		typeof claims.sub !== "string" ||
		!claims.sub.startsWith("external-agent-session:")
	)
		return null;
	return {
		sub: claims.sub,
		audience: claims.aud,
		organizationId: claims.organizationId,
	};
}

// Classification only. Tenant binding here prevents a credential for another
// host from crossing the binding; MCP verifies the signature, live session and
// the grants for each operation. Browser cookies and trust headers stay in OS.
export function matchesAgentBrowserGateway(
	claims: ReturnType<typeof agentBrowserClaims>,
	gateway: AgentBrowserGateway,
) {
	return (
		claims?.audience ===
			buildSurfaceUrl("mcp", `${gateway.tenantSlug}-unified`, {
				path: "endpoint",
			}) && claims?.organizationId === gateway.organizationId
	);
}

export function callAgentBrowserGateway(
	gateway: AgentBrowserGateway,
	authorization: string,
	code: string,
) {
	const fetchGateway = serviceBindingFetch(gateway.service);
	return mcpCall(
		`${gateway.tenantSlug}-unified`,
		"tools/call",
		{ name: "code", arguments: { code } },
		{ Authorization: authorization },
		(input, init) => fetchGateway(input, { ...init, redirect: "manual" }),
	);
}
