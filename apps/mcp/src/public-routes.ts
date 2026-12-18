import { MCP_PROTOCOL_VERSION_HEADER } from "@tedix/mcp-shared/protocol";
import { MCP_SUPPORTED_PROTOCOL_VERSIONS } from "@tedix/mcp-shared/transport-protocol";
import { installHonoErrorHandlers } from "@tedix/worker-kit/errors";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { extractAppFromHostname, resolveRequestHostname } from "./hostname";
import { fetchWidgetHtml } from "./mcp/utils/widget";
import { getCorsOrigins } from "./cors-origins";
import { handleWellKnown } from "./well-known";
import { handleFavicon, handleServerCard } from "./well-known-server-card";
import { unsupportedProtocolVersionResponse } from "./json-rpc-envelope";

export const honoApp = new Hono<{
	Bindings: CloudflareEnv & { debugTedixHost?: string };
}>();

installHonoErrorHandlers(honoApp, { service: "mcp", markUnmatchedRoute: true });

honoApp.use("*", async (c, next) => {
	const origins = getCorsOrigins(c.env);
	const corsMiddleware = cors({
		origin: origins.length > 0 ? origins : "*",
		credentials: true,
	});
	return corsMiddleware(c, next);
});

// deployedSha is the release SHA this Worker is actually running, and the
// only unauthenticated way to see it. It is deliberately the same GIT_SHA var
// that keys the aggregate surface cache (see aggregateSurfaceCacheKey), so a
// deploy that fails to stamp it is visible here instead of silently keying the
// cache on a stale value.
// authz: public — unauthenticated liveness + deployed-sha probe; serves no tenant data.
honoApp.get("/health", (c) =>
	c.json(
		{
			status: "ok",
			service: "mcp",
			deployedSha: String(c.env.GIT_SHA || "unknown"),
			timestamp: new Date().toISOString(),
		},
		200,
		{ "Cache-Control": "no-store" },
	),
);

// Debug endpoints
// authz: public — development-only debug surface; returns 404 outside environment=development.
honoApp.get("/debug/hostname", (c) => {
	const debugEnv = c.env as CloudflareEnv;
	if (debugEnv.ENVIRONMENT !== "development") {
		return c.text("Not Found", 404);
	}
	const env = c.env as CloudflareEnv;
	const url = new URL(c.req.url);
	const xOriginalHost = c.req.header("x-original-host");
	const xForwardedHost = c.req.header("x-forwarded-host");
	const xTedixHost = c.env.debugTedixHost ?? c.req.header("x-tedix-host");
	const hostHeader = c.req.header("host");

	const routingHeaders = new Headers(c.req.raw.headers);
	if (xTedixHost !== undefined) routingHeaders.set("x-tedix-host", xTedixHost);
	const hostname = resolveRequestHostname(routingHeaders, url, env);

	const hostnameInfo = extractAppFromHostname(hostname, env);

	// Only include safe routing headers, never auth/cookie headers
	const safeHeaderKeys = new Set([
		"host",
		"x-original-host",
		"x-forwarded-host",
		"x-tedix-host",
		"x-forwarded-for",
		"x-forwarded-proto",
		"content-type",
		"accept",
		"user-agent",
		"cf-connecting-ip",
		"cf-ray",
	]);
	const safeHeaders: Record<string, string> = {};
	c.req.raw.headers.forEach((value, key) => {
		if (safeHeaderKeys.has(key)) {
			safeHeaders[key] = value;
		}
	});

	if (xTedixHost !== undefined) safeHeaders["x-tedix-host"] = xTedixHost;

	return c.json({
		urlHostname: url.hostname,
		xOriginalHost,
		xForwardedHost,
		xTedixHost,
		hostHeader,
		resolvedHostname: hostname,
		hostnameInfo,
		headers: safeHeaders,
	});
});

// authz: public — development-only debug surface; returns 404 outside environment=development.
honoApp.get("/debug/widget-html", async (c) => {
	const env = c.env as CloudflareEnv;
	if (env.ENVIRONMENT !== "development") {
		return c.text("Not Found", 404);
	}
	const route = c.req.query("route") || "/tedix/search-listings";
	const widgetUrl = env.MCP_UI_URL;
	const isDev = env.ENVIRONMENT === "development";

	try {
		const html = await fetchWidgetHtml(widgetUrl, route, {
			signal: c.req.raw.signal,
		});

		const preview = html.substring(0, 2000);
		const hasBaseHref = html.includes('<base href="');

		return c.json({
			success: true,
			widgetUrl,
			route,
			isDevelopment: isDev,
			validation: {
				hasBaseHref,
				totalLength: html.length,
			},
			preview: preview + (html.length > 2000 ? "\n... (truncated)" : ""),
		});
	} catch (error) {
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : "Unknown error",
				widgetUrl,
				route,
				isDevelopment: isDev,
			},
			500,
		);
	}
});

export function handlePublicProbe(
	request: Request,
	url: URL,
	env: CloudflareEnv,
	ctx: ExecutionContext,
	isDev: boolean,
	debugTedixHost: string | undefined,
): Response | Promise<Response> | undefined {
	// authz: public — health probe plus the dev-only /debug/* Hono surface.
	if (
		url.pathname === "/health" ||
		(isDev && url.pathname.startsWith("/debug/"))
	) {
		return honoApp.fetch(
			request,
			debugTedixHost === undefined ? env : { ...env, debugTedixHost },
			ctx,
		);
	}
	return undefined;
}

export async function handlePublicRoutes(
	request: Request,
	url: URL,
	hostname: string,
	env: CloudflareEnv,
	ctx: Pick<ExecutionContext, "waitUntil">,
): Promise<Response | undefined> {
	const baseMcpOrigin = env.MCP_URL;

	// MCP CORS preflight must answer before auth — OPTIONS carries no
	// credentials, so browser-hosted modern clients otherwise get 401 and
	// cannot negotiate. Advertise the full modern header set.
	// authz: public — CORS preflight returns only transport headers.
	if (
		request.method === "OPTIONS" &&
		(url.pathname === "/mcp" || url.pathname.startsWith("/mcp/"))
	) {
		const requestedParamHeaders = (
			request.headers.get("Access-Control-Request-Headers") ?? ""
		)
			.split(",")
			.map((header) => header.trim())
			.filter((header) => /^mcp-param-/i.test(header));
		const allowedHeaders = [
			"Content-Type",
			"Accept",
			"Authorization",
			"MCP-Protocol-Version",
			"Mcp-Session-Id",
			"Mcp-Method",
			"Mcp-Name",
			"X-API-Key",
			...requestedParamHeaders,
		];
		return new Response(null, {
			status: 204,
			headers: {
				// Echoes any origin (bearer-authenticated MCP) and adds X-API-Key +
				// reflected Mcp-Param-* headers: not the worker-kit allowlist/constants.
				"Access-Control-Allow-Origin": request.headers.get("Origin") ?? "*",
				"Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
				"Access-Control-Allow-Headers": [...new Set(allowedHeaders)].join(", "),
				"Access-Control-Max-Age": "86400",
			},
		});
	}

	// Legacy initialization has no version header. Explicit versions must
	// belong to the same compatibility ladder advertised by the transport.
	const protocolVersion = request.headers.get(MCP_PROTOCOL_VERSION_HEADER);
	if (
		request.method === "POST" &&
		(url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) &&
		protocolVersion !== null &&
		!MCP_SUPPORTED_PROTOCOL_VERSIONS.includes(protocolVersion)
	) {
		return unsupportedProtocolVersionResponse(request, protocolVersion);
	}

	if (
		!baseMcpOrigin &&
		(url.pathname === "/mcp" || url.pathname.startsWith("/mcp/"))
	) {
		return new Response(
			JSON.stringify({
				error: "Server misconfiguration",
				message: "MCP_URL must be set for MCP routing.",
			}),
			{
				status: 500,
				headers: { "Content-Type": "application/json" },
			},
		);
	}

	// authz: public — the host's icon for directory listings.
	if (
		url.pathname === "/favicon.ico" &&
		(request.method === "GET" || request.method === "HEAD")
	) {
		return handleFavicon(hostname, env, ctx);
	}

	// authz: public — the MCP Server Card is a static, credential-free
	// description of this endpoint (SEP-2127).
	if (
		url.pathname === "/mcp/server-card" &&
		(request.method === "GET" || request.method === "HEAD")
	) {
		return handleServerCard(hostname, env, ctx);
	}

	// Step 1: Handle .well-known routes
	// authz: public — OAuth/MCP discovery documents are spec-mandated unauthenticated.
	if (url.pathname.startsWith("/.well-known/")) {
		const wellKnownResponse = await handleWellKnown(url, hostname, env, ctx);
		if (wellKnownResponse) {
			return wellKnownResponse;
		}
	}

	// authz: signed installation proof; this route only revokes its own grant.
	if (url.pathname === "/mcp/revoke") {
		const { revokeInstallation } = await import("./revoke-installation");
		return revokeInstallation(request, env);
	}
	return undefined;
}
