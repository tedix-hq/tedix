import { collectAdvertisedScopes } from "@tedix/api-contract/utils/mcp-scope-catalog";
import { CAPABILITY_SCOPES } from "@tedix/mcp-shared/auth/scopes";
import { handleProtectedResource } from "@tedix/mcp-shared/well-known";
import {
	getDescopeAuthServerUrl,
	getDescopeDiscoveryUrl,
} from "@tedix/mcp-shared/well-known/oauth";
import { getApiClient } from "./lib/api-client";
import { contentFreeMcpException, createMcpLogger } from "./log";
import { mcpPlatformHosts } from "./platform-hosts";
import {
	isRetryableUpstreamError,
	upstreamUnavailableResponse,
} from "./upstream";
import { resolveAppMcpConfig } from "./well-known-app";

const log = createMcpLogger("mcp.well_known");

const DESCOPE_SCOPES_TIMEOUT_MS = 3_000;

async function loadDescopeSupportedScopes(params: {
	projectId: string;
	resourceId: string;
	baseUrl: string;
}): Promise<string[] | null> {
	const discoveryUrl = getDescopeDiscoveryUrl(
		params.projectId,
		params.resourceId,
		params.baseUrl,
	);
	try {
		const response = await fetch(discoveryUrl, {
			headers: { Accept: "application/json" },
			signal: AbortSignal.timeout(DESCOPE_SCOPES_TIMEOUT_MS),
		});
		if (!response.ok) return null;

		const metadata = (await response.json()) as {
			scopes_supported?: unknown;
		};
		if (!Array.isArray(metadata.scopes_supported)) return null;

		const scopes = metadata.scopes_supported.filter(
			(scope): scope is string => typeof scope === "string" && scope.length > 0,
		);
		return scopes.length > 0 ? [...new Set(scopes)].sort() : null;
	} catch (error) {
		log.warn("Failed to load Descope AIH scopes; falling back to D1 metadata", {
			event: "well_known.aih_scopes_failed",
			outcome: "unavailable",
			reason: "aih_discovery_failed",
			error: contentFreeMcpException(error),
		});
		return null;
	}
}

const CAPABILITY_SCOPE_SET: ReadonlySet<string> = new Set(CAPABILITY_SCOPES);

/**
 * Keep exact scope names that the authorization server registers.
 *
 * `scopes_supported` is a promise to OAuth clients: every entry is something
 * they may request. The Descope-sourced list keeps that promise, but the D1
 * fallback below is built from `mcpConfig.toolScopes`, which carries internal
 * tool-authorization scopes. Those are checked by us, per tool, after a token
 * is issued — they are not registered with Descope and cannot be granted.
 *
 * Advertising one is not a cosmetic mismatch, it breaks login outright: a client
 * that requests every advertised scope gets the whole authorization rejected
 * by Descope with "Received invalid scope".
 *
 * The capability catalog is granular, so `.read`, `.write`, and `.admin` are
 * first-class grantable scopes. Tenant policy-mode per-tool scopes are passed
 * through unchanged as well.
 */
function normalizeAdvertisedScopeNames(names: readonly string[]): string[] {
	const normalized = new Set<string>();
	for (const name of names) {
		const separator = name.indexOf(".");
		const parent = separator > 0 ? name.slice(0, separator) : null;
		normalized.add(parent && CAPABILITY_SCOPE_SET.has(parent) ? parent : name);
	}
	return [...normalized].sort();
}

export async function handleOAuthMetadata(
	hostname: string,
	env: CloudflareEnv,
	ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<Response> {
	const { hostnameInfo, app, mcpConfig, tools, upstreamUnavailable } =
		await resolveAppMcpConfig(hostname, env, ctx);

	// Don't let a transient apps/api outage make a configured OAuth server briefly
	// advertise no auth (404). Return 503 + Retry-After so clients retry discovery.
	if (upstreamUnavailable) {
		return upstreamUnavailableResponse();
	}

	// Explicit no-store on every negative/config-error branch below: none are
	// safe to let the Workers Cache tier (wrangler.jsonc `cache.enabled`) retain
	// — an app can gain OAuth config (descopeResourceId, tool scopes) moments
	// after a caller sees one of these, and a stale negative must not persist.
	if (hostnameInfo.type === "base_domain" && !app) {
		return new Response(
			JSON.stringify({
				error: "App subdomain required",
				message: `Use {app}.${mcpPlatformHosts(env).mcpHostSuffix} format for OAuth metadata.`,
			}),
			{
				status: 400,
				headers: {
					"Content-Type": "application/json",
					"Cache-Control": "private, no-store",
				},
			},
		);
	}

	// A public app has no Tedix sign-in, but its organization can still offer
	// account access to personal agents through its own Poppy issuer.
	if (app?.organizationId && mcpConfig?.authMode === "public") {
		try {
			const poppy = await getApiClient({
				serviceFetch: env.API_SERVICE,
				orgId: app.organizationId,
			}).osTenant.personalAgentResource({
				organizationId: app.organizationId,
				appId: app.id,
				hostname,
			});
			if (poppy)
				return Response.json(
					{
						resource: poppy.resource,
						authorization_servers: [poppy.authorizationServer],
						bearer_methods_supported: ["header"],
						scopes_supported: poppy.scopes,
					},
					{ headers: { "Cache-Control": "private, no-store" } },
				);
		} catch (error) {
			log.warn("Failed to load Poppy sign-in metadata", {
				event: "well_known.poppy_resource_failed",
				outcome: "unavailable",
				error: contentFreeMcpException(error),
			});
			if (isRetryableUpstreamError(error)) return upstreamUnavailableResponse();
		}
	}

	const advertisedScopes = collectAdvertisedScopes({
		mcpConfig,
		tools: tools.map((tool) => ({
			name: tool.toolId,
			description: tool.description ?? undefined,
		})),
	});

	// If app has a custom protectedResourceMetadata override, keep its auth
	// server/scopes but bind `resource` to the endpoint that served this document.
	// Copied aggregate-app config must never make one tenant gateway advertise a
	// different tenant's resource URL; SDK OAuth clients correctly reject that.
	// Never edge-cache OAuth metadata. The MCP Worker serves many tenant hosts
	// from one zone and its configured cache key is not host-partitioned; caching
	// this response can leak one tenant's resource/as metadata onto another host.
	if (mcpConfig?.protectedResourceMetadata) {
		const metadata = {
			...mcpConfig.protectedResourceMetadata,
			resource: `https://${hostname}/mcp`,
			// Hosts otherwise request every advertised permission before consent.
			scopes_supported: [],
		};
		return new Response(JSON.stringify(metadata, null, 2), {
			headers: {
				"Content-Type": "application/json",
				"Cache-Control": "private, no-store",
			},
		});
	}

	// No OAuth config = no scopes = 404
	if (advertisedScopes.length === 0) {
		return new Response(JSON.stringify({ error: "not_found" }), {
			status: 404,
			headers: {
				"Content-Type": "application/json",
				"Cache-Control": "private, no-store",
			},
		});
	}

	// Require descopeResourceId -- without it there's no valid authorization server
	if (!mcpConfig?.descopeResourceId) {
		return new Response(
			JSON.stringify({
				error: "configuration_error",
				message:
					"OAuth requires descopeResourceId in mcpConfig. Register this MCP server in the Descope Agentic Identity Hub.",
			}),
			{
				status: 404,
				headers: {
					"Content-Type": "application/json",
					"Cache-Control": "private, no-store",
				},
			},
		);
	}

	const authServerUrl = getDescopeAuthServerUrl(
		env.DESCOPE_PROJECT_ID,
		mcpConfig.descopeResourceId,
		env.DESCOPE_AIH_BASE_URL,
	);
	const descopeScopes = await loadDescopeSupportedScopes({
		projectId: env.DESCOPE_PROJECT_ID,
		resourceId: mcpConfig.descopeResourceId,
		baseUrl: env.DESCOPE_AIH_BASE_URL,
	});

	// resource_documentation: config-driven, with sensible default
	const resourceDocumentation =
		(mcpConfig?.resourceDocumentation as string | undefined) ??
		(app
			? `${mcpPlatformHosts(env).docsUrl}/apps/${app.slug}`
			: `${mcpPlatformHosts(env).docsUrl}/mcp`);

	// Delegate shape construction to the shared package, then force no-store for
	// the same cross-host isolation invariant as the override branch above.
	const response = handleProtectedResource({
		resource: `https://${hostname}/mcp`,
		authorizationServers: [authServerUrl],
		scopesSupported: normalizeAdvertisedScopeNames(
			descopeScopes ?? advertisedScopes.map((scope) => scope.name),
		),
		resourceDocumentation,
		scopeDescriptions: mcpConfig?.scopeDescriptions,
		cacheTagAppId: app?.id,
	});
	const headers = new Headers(response.headers);
	headers.set("Cache-Control", "private, no-store");
	headers.delete("Cache-Tag");
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}
