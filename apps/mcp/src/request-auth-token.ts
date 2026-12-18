import { validateAuth } from "./auth-helpers";
import { isTrustedBrowserBridge } from "./auth-token";
import { resolveMcpExpectedAudience } from "./m2m-token-audience";
import { recordMcpAccessDenial } from "./mcp/security-decision";
import type { ResolvedApp } from "./resolution-types";

export async function verifyRequestToken({
	request,
	hostname,
	env,
	ctx,
	earlyResolvedApp,
	hasAuthHeader,
	hasApiKeyHeader,
	markAuth,
}: {
	request: Request;
	hostname: string;
	env: CloudflareEnv;
	ctx: ExecutionContext;
	earlyResolvedApp: ResolvedApp | null;
	hasAuthHeader: string | null;
	hasApiKeyHeader: string | null;
	markAuth: (stage: string) => void;
}) {
	const earlyAuthMode = earlyResolvedApp?.metadata?.mcpConfig?.authMode as
		| string
		| undefined;
	const trustedBrowserBridge = isTrustedBrowserBridge(request.headers);
	if (!hasAuthHeader && hasApiKeyHeader) {
		const apiKey = hasApiKeyHeader;
		const headers = new Headers(request.headers);
		headers.set("Authorization", `Bearer ${apiKey}`);
		headers.delete("X-API-Key");
		request = new Request(request.url, {
			method: request.method,
			headers,
			body: request.body,
			signal: request.signal,
			// @ts-expect-error — duplex needed for streaming body in Workers
			duplex: "half",
		});
	}

	// The credential transport header cannot exempt a human OAuth grant
	// from its exact resource audience or live consent checks.
	const expectedAudience = trustedBrowserBridge
		? undefined
		: resolveMcpExpectedAudience({
				hostname,
				authMode: earlyAuthMode,
				configuredAudience:
					earlyResolvedApp?.metadata?.mcpConfig?.expectedAudience,
			});
	if (!trustedBrowserBridge && !expectedAudience) {
		if (earlyResolvedApp) {
			await recordMcpAccessDenial({
				request,
				resolvedApp: earlyResolvedApp,
				env,
				ctx,
				reason: "oauth_audience_not_configured",
				httpStatus: 503,
			});
		}
		return new Response(
			JSON.stringify({
				error: "oauth_audience_not_configured",
				message:
					"This proxy-target MCP server has no configured OAuth audience.",
			}),
			{ status: 503, headers: { "Content-Type": "application/json" } },
		);
	}
	const authResult = await validateAuth(request, env, {
		hostname,
		expectedAudience: expectedAudience ?? undefined,
		mcpServerId:
			typeof earlyResolvedApp?.metadata?.mcpConfig?.descopeResourceId ===
			"string"
				? earlyResolvedApp.metadata.mcpConfig.descopeResourceId
				: undefined,
	});
	markAuth("token");

	if (authResult instanceof Response) {
		if (earlyResolvedApp) {
			await recordMcpAccessDenial({
				request,
				resolvedApp: earlyResolvedApp,
				env,
				ctx,
				reason: "authentication_failed",
				httpStatus: authResult.status,
			});
		}
		return authResult;
	}

	return { request, authResult, trustedBrowserBridge, expectedAudience };
}
