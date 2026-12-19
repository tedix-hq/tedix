import {
	callRpc,
	type FetcherLike,
	serviceBindingFetch,
} from "@tedix/api-client/internal";
import { validateToken } from "@tedix/auth/jwt";
import {
	canonicalizeProductSessionCookieHeader,
	resolveProductSession,
} from "@tedix/auth/product-session-cookies";
import type { OsTenantRoute } from "@/shared/os-tenant";
import { OS_BROKER_SESSION_COOKIE } from "./auth/session-broker";
import {
	handleWidgetMcp,
	handleWidgetResource,
	type WidgetProxyFetch,
	type WidgetServiceIdentity,
} from "./widgets/proxy";
import { refuse } from "./os-worker-responses";
import {
	withBrokerApiSession,
	isLocalDemoOrigin,
	withLocalDemoAuthorization,
} from "./os-worker-sessions";
import type { OsRouterEnv } from "./worker";

/**
 * Sends a view request meant for an app's MCP host (`https://{app}.mcp.…/mcp`)
 * to the local MCP service, which names apps as `{app}.localhost`.
 */
function localMcpFetch(mcp: FetcherLike): WidgetProxyFetch {
	const send = serviceBindingFetch(mcp);
	return (input, init) =>
		send(`http://${new URL(input).hostname.split(".")[0]}.localhost/mcp`, init);
}

type WidgetSessionVerifier = typeof validateToken;

const MCP_BRIDGE_PATHS = new Set([
	"/widgets/resource",
	"/widgets/mcp",
	"/mcp",
	"/_tedix/webmcp/portable-call",
]);

/**
 * Verify the host-only browser session before projecting it across the
 * in-process MCP service binding. The exact signed session crosses only that
 * private boundary; the MCP edge revalidates it as OAuth user authority and
 * independently applies app/tool authorization. A tenant mismatch fails closed
 * before any MCP request.
 */
export async function authenticateWidgetBridge(
	request: Request,
	env: OsRouterEnv,
	hostTenantId: string,
	verify: WidgetSessionVerifier = validateToken,
): Promise<{
	request: Request;
	serviceIdentity: WidgetServiceIdentity;
} | null> {
	const authenticated = withBrokerApiSession(request, OS_BROKER_SESSION_COOKIE);
	if (!authenticated || !env.DESCOPE_PROJECT_ID) return null;
	const session = resolveProductSession(
		request.headers.get("Cookie"),
		OS_BROKER_SESSION_COOKIE,
	);
	if (!session) return null;
	try {
		const payload = await verify(session, {
			projectId: env.DESCOPE_PROJECT_ID,
		});
		const subject = typeof payload.sub === "string" ? payload.sub : null;
		const tenantId = typeof payload.dct === "string" ? payload.dct : null;
		if (!subject || tenantId !== hostTenantId) return null;
		return {
			request: authenticated,
			serviceIdentity: { sessionToken: session, tenantId: hostTenantId },
		};
	} catch {
		return null;
	}
}

type BrowserMcpAuthorizationResolver = (input: {
	request: Request;
	env: OsRouterEnv;
	hostTenantId: string;
}) => Promise<readonly string[]>;

async function resolveBrowserMcpAuthorization(input: {
	request: Request;
	env: OsRouterEnv;
	hostTenantId: string;
}): Promise<readonly string[]> {
	if (!input.env.API_SERVICE) throw new Error("API service unavailable");
	const authorization = await callRpc<{
		policyVersion: 1;
		scopes: string[];
	}>(
		"userSettings/getBrowserMcpAuthorization",
		{},
		{
			apiUrl: "https://api",
			fetch: serviceBindingFetch(input.env.API_SERVICE),
			headers: {
				Cookie:
					canonicalizeProductSessionCookieHeader(
						input.request.headers.get("Cookie"),
						OS_BROKER_SESSION_COOKIE,
					) ?? "",
				"X-Tedix-Tenant-Id": input.hostTenantId,
			},
			timeoutMs: 5_000,
		},
	);
	return authorization.scopes;
}

/** Re-resolve the signed user's tenant capabilities for one WebMCP request. */
async function authorizeBrowserMcpBridge(
	request: Request,
	env: OsRouterEnv,
	hostTenantId: string,
	serviceIdentity: WidgetServiceIdentity,
	resolve: BrowserMcpAuthorizationResolver = resolveBrowserMcpAuthorization,
): Promise<WidgetServiceIdentity | null> {
	try {
		const scopes = await resolve({ request, env, hostTenantId });
		return { ...serviceIdentity, browserMcpScopes: [...scopes] };
	} catch {
		return null;
	}
}

export async function handleMcpBridgeRequest(
	request: Request,
	env: OsRouterEnv,
	url: URL,
	tenant: OsTenantRoute,
	hostTenantId: string | null,
): Promise<Response | null> {
	// Governed widget bridge (docs/engineering/mcp/apps.md): the SPA fetches ui://
	// resources and relays widget-originated MCP calls through these
	// same-origin endpoints; the caller's own session rides through and
	// iframes never see a token. Tenant hosts only, apart from a local run;
	// any other host says so instead of answering with the page shell.
	if (
		tenant.kind !== "tenant" &&
		(url.pathname === "/widgets/resource" || url.pathname === "/widgets/mcp") &&
		isLocalDemoOrigin(request, env)
	) {
		// A local run signs in with the local bearer, like `/collab`, and reaches
		// the local MCP service instead of an app's public host.
		const authenticated = withLocalDemoAuthorization(request, env);
		if (!authenticated || !env.MCP_SERVICE)
			return refuse(503, "Views are unavailable in this local run.");
		const mcpFetch = localMcpFetch(env.MCP_SERVICE);
		return url.pathname === "/widgets/resource"
			? handleWidgetResource(authenticated, url, mcpFetch)
			: handleWidgetMcp(authenticated, url, mcpFetch);
	}
	if (
		tenant.kind !== "tenant" &&
		(url.pathname === "/widgets/resource" || url.pathname === "/widgets/mcp")
	) {
		return refuse(404, "Views are not served at this address.");
	}
	// Authenticating wraps the request and takes its body, so any other path
	// must reach the asset fallback with the original request untouched.
	if (tenant.kind === "tenant" && MCP_BRIDGE_PATHS.has(url.pathname)) {
		const authenticated: {
			request: Request;
			serviceIdentity?: WidgetServiceIdentity;
		} | null =
			env.MCP_SERVICE && hostTenantId
				? await authenticateWidgetBridge(request, env, hostTenantId)
				: (() => {
						const fallback = withBrokerApiSession(
							request,
							OS_BROKER_SESSION_COOKIE,
							false,
							hostTenantId,
						);
						return fallback ? { request: fallback } : null;
					})();
		const mcpFetch = env.MCP_SERVICE
			? serviceBindingFetch(env.MCP_SERVICE)
			: undefined;
		if (
			(url.pathname === "/widgets/resource" ||
				url.pathname === "/widgets/mcp") &&
			env.MCP_SERVICE
		) {
			if (!hostTenantId || !env.API_SERVICE) {
				return refuse(503, "Browser MCP authorization is unavailable.");
			}
			if (!authenticated?.serviceIdentity) {
				return refuse(401, "Authentication required.");
			}
			const browserIdentity = await authorizeBrowserMcpBridge(
				request,
				env,
				hostTenantId,
				authenticated.serviceIdentity,
			);
			if (!browserIdentity) {
				return refuse(403, "Browser MCP authorization was not granted.");
			}
			authenticated.serviceIdentity = browserIdentity;
		}
		if (url.pathname === "/widgets/resource") {
			if (!authenticated) return refuse(401, "Authentication required.");
			return handleWidgetResource(
				authenticated.request,
				url,
				mcpFetch,
				authenticated.serviceIdentity,
			);
		}
		if (url.pathname === "/widgets/mcp") {
			if (!authenticated) return refuse(401, "Authentication required.");
			return handleWidgetMcp(
				authenticated.request,
				url,
				mcpFetch,
				authenticated.serviceIdentity,
			);
		}
		// WebMCP bridge: a same-origin streamable-HTTP
		// MCP endpoint for in-page browser agents. The injected WebMCP bridge
		// script discovers tools here with the visitor's own session; the MCP
		// edge stays the authority on every call.
		if (url.pathname === "/mcp") {
			if (!authenticated) return refuse(401, "Authentication required.");
			if (!hostTenantId) return refuse(404, "Organization is not provisioned.");
			if (!env.API_SERVICE) {
				return refuse(503, "Browser MCP authorization is unavailable.");
			}
			const browserIdentity = await authorizeBrowserMcpBridge(
				request,
				env,
				hostTenantId,
				authenticated.serviceIdentity!,
			);
			if (!browserIdentity) {
				return refuse(403, "Browser MCP authorization was not granted.");
			}
			authenticated.serviceIdentity = browserIdentity;
			const { handleWebMcpEndpoint } = await import("./webmcp/endpoint");
			return handleWebMcpEndpoint(
				authenticated.request,
				url,
				tenant.slug,
				mcpFetch,
				authenticated.serviceIdentity,
			);
		}
		if (url.pathname === "/_tedix/webmcp/portable-call") {
			if (!authenticated) return refuse(401, "Authentication required.");
			if (!hostTenantId || !env.API_SERVICE || !authenticated.serviceIdentity)
				return refuse(503, "Portable route authorization is unavailable.");
			const browserIdentity = await authorizeBrowserMcpBridge(
				request,
				env,
				hostTenantId,
				authenticated.serviceIdentity,
			);
			if (!browserIdentity)
				return refuse(403, "Browser MCP authorization was not granted.");
			const { handleOsPortableCall } = await import("./webmcp/endpoint");
			return handleOsPortableCall(
				authenticated.request,
				url,
				tenant.slug,
				browserIdentity,
				async (input) => {
					try {
						const verdict = await callRpc<{ authorized: true }>(
							"tedis/authorizeOsPortableCall",
							input,
							{
								apiUrl: "https://api",
								fetch: serviceBindingFetch(env.API_SERVICE!),
								headers: {
									"X-Service-Binding": "true",
									Cookie:
										canonicalizeProductSessionCookieHeader(
											request.headers.get("Cookie"),
											OS_BROKER_SESSION_COOKIE,
										) ?? "",
									"X-Tedix-Tenant-Id": hostTenantId,
								},
								timeoutMs: 5_000,
							},
						);
						return verdict.authorized === true;
					} catch {
						return false;
					}
				},
				mcpFetch,
			);
		}
	}
	return null;
}
