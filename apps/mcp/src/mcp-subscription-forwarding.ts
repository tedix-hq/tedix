import { getAllowedMcpOrigins, normalizeOrigin } from "./mcp-origin";
import type { ResolvedApp } from "./resolution-types";

export type McpSubscriptionBindingEnv = CloudflareEnv & {
	MCP_SUBSCRIPTIONS?: DurableObjectNamespace;
};

const SUBSCRIPTION_FORWARD_HEADER_ALLOWLIST = new Set([
	"authorization",
	"x-api-key",
	"x-service-binding",
	"x-tedix-acting-user",
	"x-tedix-kernel",
	"x-tedix-org-id",
	"x-tedix-tedi-id",
	"x-tedix-skill-id",
	"x-tedix-skill-run-id",
]);

export function collectSubscriptionForwardHeaders(
	headers: Headers,
): Record<string, string> {
	const forwarded: Record<string, string> = {};
	for (const [name, value] of headers) {
		const lower = name.toLowerCase();
		if (
			SUBSCRIPTION_FORWARD_HEADER_ALLOWLIST.has(lower) ||
			lower.startsWith("x-tedix-auth-")
		) {
			forwarded[name] = value;
		}
	}
	return forwarded;
}

export function subscriptionCorsOrigin(
	request: Request,
	env: CloudflareEnv,
	resolvedApp: ResolvedApp,
): string {
	const allowedOrigins = getAllowedMcpOrigins(request, env, resolvedApp);
	return (
		normalizeOrigin(request.headers.get("Origin") ?? "") ??
		allowedOrigins[0] ??
		new URL(request.url).origin
	);
}
