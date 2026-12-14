import { decodeTokenUnsafe } from "@tedix/auth/jwt";
import { buildSurfaceUrl, resolveSurfaceTenant } from "@tedix/tenant-directory";
import type { Route } from "playwright";
import { resolveExternalAgentAuth } from "../../../../packages/cli/src/external-agent-credentials";

export async function fetchWithAgent(route: Route, authorization: string) {
	// Playwright's request client adds the credential outside the page. Never
	// send it on redirects or let page code observe it as a request header.
	const request = route.request();
	const headers: Record<string, string> = { Authorization: authorization };
	if (request.isNavigationRequest()) headers.Accept = "text/html";
	const contentType = request.headers()["content-type"];
	if (contentType) headers["Content-Type"] = contentType;
	const response = await route
		.fetch({
			headers,
			maxRedirects: 0,
			timeout: 45_000,
		})
		.catch(() => null);
	if (!response) return route.abort();
	if (response.status() >= 300 && response.status() < 400)
		return route.fulfill({ status: 401, body: "Agent request redirected." });
	await route.fulfill({ response });
}

export async function resolveAgentSession() {
	const {
		TEDIX_EXTERNAL_AGENT: selector,
		TEDIX_AGENT_SESSION: sessionKey,
		TEDIX_WORKSPACE: workspace,
		TEDIX_ORGANIZATION: organization,
	} = process.env;
	if (!selector || !sessionKey || !workspace || !organization)
		throw new Error("Run this check inside a Tedix external-agent session.");

	const auth = await resolveExternalAgentAuth({
		workspace,
		organization,
		selector,
		sessionKey,
	});
	const endpoint = new URL(auth.mcpUrl);
	const tenant = resolveSurfaceTenant(endpoint.hostname, {
		expectedSurface: "mcp",
	});
	const slug = tenant.slug?.endsWith("-unified")
		? tenant.slug.slice(0, -"-unified".length)
		: null;
	const osUrl = buildSurfaceUrl("os", slug);
	if (
		tenant.kind !== "tenant" ||
		!osUrl ||
		endpoint.href !== buildSurfaceUrl("mcp", tenant.slug, { path: "endpoint" })
	)
		throw new Error(
			"The agent must use its organization's canonical unified gateway.",
		);

	const authorization = auth.headers.Authorization;
	const claims =
		authorization && decodeTokenUnsafe(authorization.slice("Bearer ".length));
	if (
		!claims ||
		claims.iss !== "tedix:token-exchange" ||
		typeof claims.sub !== "string" ||
		!claims.sub.startsWith("external-agent-session:") ||
		claims.aud !== endpoint.href
	)
		throw new Error(
			"A verified external-agent session credential is required.",
		);

	const agentSessionId = claims.sub.slice("external-agent-session:".length);
	return { slug, osUrl, authorization, claims, agentSessionId };
}
