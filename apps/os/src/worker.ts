/**
 * Tedix OS origin router.
 *
 * The Worker runs before assets on every route so the origin can refuse an
 * unprovisioned tenant before any shell HTML is served, and so response
 * headers are set by code rather than by a static `_headers` file that only
 * applies to asset hits: `apps/os` owns its origin.
 *
 * The router deliberately holds no authority. It resolves the tenant from the
 * host for ROUTING only; every authorization decision is re-derived by
 * `apps/api` from the caller's identity. It executes no user code, holds no
 * tenant secrets, and owns no canonical state.
 *
 * Because the `*.os.tedix.dev` wildcard DNS record exists, every
 * slug resolves at the edge, so the fail-closed property moved here: a slug is
 * served the shell only when `apps/api` confirms its organization carries the
 * explicit `features.os` provisioning flag. Resolution goes over the
 * API_SERVICE binding and is Cache API cached; a resolver outage without a
 * cached answer refuses 503 rather than serving unknown tenants.
 *
 * Typed against the standard fetch interfaces rather than Cloudflare's worker
 * types so this module stays testable in the app's DOM-lib test environment
 * and carries no runtime dependency on a Workers-only global.
 */
import {
	callRpc,
	type FetcherLike,
	serviceBindingFetch,
} from "@tedix/api-client/internal";
import { releaseManifest } from "@tedix/api-contract/utils/release-manifest";
import { AGENT_BROWSER_CHAT_PATH } from "@tedix/api-contract/schemas/agent-browser-chat";
import {
	agentBrowserClaims,
	matchesAgentBrowserGateway,
} from "./auth/agent-browser-gateway";
import {
	handleAgentBrowserWork,
	isAgentWorkDocument,
} from "./auth/agent-browser-work";
import { handleAgentBrowserChat } from "./auth/agent-browser-chat";
import {
	agentAppDocument,
	agentConnectedAgentsDocument,
	agentBillingDocument,
	agentPaymentsDocument,
	agentSidebarDocument,
	agentTeamDocument,
	agentWorkspaceDocument,
	parseAgentAppFixture,
} from "./auth/agent-browser-documents";
import {
	handleAgentBrowserPage,
	isAgentPageRequest,
} from "./auth/agent-browser-pages";
import { handleTediConsole } from "./auth/tedi-console";
import { resolveOsTenant } from "@/shared/os-tenant";
import { handleCliOAuthRelay } from "./auth/cli-oauth-relay";
import {
	handleOsSessionBroker,
	isOsRenewalCallback,
	OS_BROKER_SESSION_COOKIE,
	type OsSessionBrokerEnv,
} from "./auth/session-broker";
import { CAPN_ROUTE_PATH } from "./capnweb/contract";
import { parseWorkspaceChatPath } from "./lib/workspace-chat-path";
import { createOsClientErrorIngest } from "./lib/error-reporting/ingest";
import { OS_CLIENT_ERROR_PATH } from "./lib/error-reporting/report";
import { WEBMCP_TELEMETRY_PATH } from "./lib/webmcp/telemetry";
import { createWebMcpTelemetryIngest } from "./lib/webmcp/telemetry-ingest";
import { handleOAuthClientMetadata } from "./oauth-client-metadata";
import {
	servesWebMcpBridge,
	WEBMCP_BRIDGE_PATH,
	webMcpBridgeResponse,
} from "./webmcp/bridge-injection";
import { handleDescopeOutboundConnect } from "./os-worker-descope-connect";
import {
	type TenantResolution,
	type TenantResolver,
	resolveTenantViaApi,
	resolveWithCache,
	tenantResolutionUnavailable,
} from "./os-worker-tenant-resolution";
import {
	withSecurityHeaders,
	isDocumentNavigation,
	refuse,
} from "./os-worker-responses";
import {
	withBrokerApiSession,
	checkCustomSession,
	withoutSignedOutSessions,
	reportedUserIdFromSession,
	withCollabSession,
	isLocalDemoOrigin,
	withLocalDemoAuthorization,
} from "./os-worker-sessions";
import { handleCollabUpgrade } from "./os-worker-collab-upgrade";
import { handleWorkspaceChatUpgrade } from "./os-worker-upgrades";
import { handleMcpBridgeRequest } from "./os-worker-mcp-bridge";
import { handleApiRequest } from "./os-worker-api";
import { serveOsAsset } from "./os-worker-assets";

/** Structural slice of a Durable Object namespace so tests stay DOM-lib clean. */
export interface DurableObjectNamespaceLike {
	idFromName(name: string): unknown;
	get(id: unknown): { fetch(request: Request): Promise<Response> };
}

export interface OsRouterEnv extends OsSessionBrokerEnv {
	readonly ASSETS: { fetch(request: Request): Promise<Response> };
	readonly OS_SCRIPTS?: {
		get(key: string): Promise<{ body: ReadableStream } | null>;
	};
	/**
	 * Service binding to apps/api. Present in every deployed environment;
	 * absent only in the zero-account local lane, where every slug is a local
	 * fake tenant and provisioning is not enforced.
	 */
	readonly API_SERVICE?: FetcherLike;
	/** Collaborative-editing rooms; absent in the zero-account local lane. */
	readonly COLLAB_ROOM?: DurableObjectNamespaceLike;
	/**
	 * Service binding to the MCP edge worker. Required for the widget bridge
	 * in deployed environments: a public fetch to *.mcp.tedix.dev from this
	 * worker would route to the zone's dummy DNS origin (same-zone
	 * subrequest), not the MCP worker.
	 */
	readonly MCP_SERVICE?: FetcherLike;
	readonly TEDIX_AGENT_BROWSER_APP_FIXTURE?: string;
	readonly TEDIX_LOCAL_DEMO_ENABLED?: string;
	/**
	 * The workspace objects (`WorkspaceDO` in `apps/workspace-do`):
	 * `/workspace/{id}/chat` upgrades are forwarded to the object's
	 * `/subscribe` after this Worker authorized the caller. Absent on the
	 * zero-account local lane, which forwards to the mock object at
	 * `LOCAL_WORKSPACE_OBJECT_URL` instead.
	 */
	readonly WORKSPACE?: DurableObjectNamespaceLike;
	/** Where workspace objects live; empty means no restriction. */
	readonly WORKSPACE_JURISDICTION?: string;
	/** Release sha stamped by deploy:production; "unknown" outside a deploy. */
	readonly GIT_SHA?: string;
	readonly RELEASE_REPOSITORY?: string;
	readonly SHIP_RUN_ID?: string;
}

const DESCOPE_OUTBOUND_BRIDGE_PATH = "/auth/descope/v1/outbound/oauth/connect";

/**
 * One ingest per isolate: it owns the log-shed window, so it must outlive a
 * single request without being rebuilt per call.
 */
const clientErrorIngest = createOsClientErrorIngest();

/** Same per-isolate lifetime as the error sink: it owns its own log-shed window. */
const webMcpTelemetryIngest = createWebMcpTelemetryIngest();

/**
 * An unprovisioned slug must not resolve — `docs/engineering/product/tedix-os.md` makes
 * that a product rule, and serving the shell to one would leak the existence
 * and shape of the surface. `os.tedix.dev` is the central launcher: it serves
 * the SPA (the CLI-login org picker and workspace launcher) and resolves no
 * tenant, so it skips tenant provisioning and falls through to asset serving.
 */
export async function handleOsRequest(
	incoming: Request,
	env: OsRouterEnv,
	resolver: TenantResolver = resolveTenantViaApi,
): Promise<Response> {
	const startedAt = performance.now();
	let request = withoutSignedOutSessions(incoming);
	const url = new URL(request.url);
	// authz: public — identity is bound to this Worker version, never tenant or caller data.
	if (url.pathname === "/release-manifest.json") {
		const headers = { "Cache-Control": "no-store" };
		if (request.method !== "GET")
			return withSecurityHeaders(
				new Response(null, {
					status: 405,
					headers: { ...headers, Allow: "GET" },
				}),
			);
		const manifest = releaseManifest({
			repository: env.RELEASE_REPOSITORY,
			commitSha: env.GIT_SHA,
			surface: "os",
			deploymentRunId: env.SHIP_RUN_ID,
		});
		return withSecurityHeaders(
			Response.json(manifest ?? { error: "Release metadata is unavailable" }, {
				status: manifest ? 200 : 503,
				headers,
			}),
		);
	}
	let tenant = resolveOsTenant(url.hostname, env.OS_URL);
	let customResolution: (TenantResolution & { slug: string | null }) | null =
		null;
	if (tenant.kind === "invalid") {
		if (!env.API_SERVICE)
			return refuse(404, "No Tedix OS organization at this hostname.");
		try {
			customResolution = await callRpc<
				TenantResolution & { slug: string | null }
			>(
				"osTenant/resolveHostname",
				{ hostname: url.hostname },
				{
					apiUrl: "https://api",
					fetch: serviceBindingFetch(env.API_SERVICE),
					headers: { "X-Service-Binding": "true" },
					timeoutMs: 5_000,
					retry: 0,
				},
			);
		} catch {
			return tenantResolutionUnavailable(request);
		}
		if (
			!customResolution.provisioned ||
			!customResolution.slug ||
			!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(customResolution.slug)
		)
			return refuse(404, "No Tedix OS organization at this hostname.");
		tenant = { kind: "tenant", slug: customResolution.slug };
		if (customResolution.identityProvider !== "oidc") {
			try {
				request = await checkCustomSession(request, env);
			} catch {
				return refuse(503, "Session check unavailable.");
			}
		}
	}
	// authz: public — OAuth Client ID Metadata Document (CIMD, currently an
	// IETF Internet-Draft), distinct from RFC 9728 protected-resource metadata.
	// Exact HTTPS identities let each public client use the shared consent path
	// without accumulating unverified DCR registrations.
	const clientMetadata = handleOAuthClientMetadata(request);
	if (clientMetadata) return clientMetadata;
	// authz: public — exact CIMD callback broker. The state carries only a
	// validated localhost port and opaque CSRF nonce; the destination host and
	// callback path are hardcoded by handleCliOAuthRelay.
	const cliOAuthRelay = handleCliOAuthRelay(request);
	if (cliOAuthRelay) return withSecurityHeaders(cliOAuthRelay);
	// authz: public — deploy provenance only. GIT_SHA is stamped at deploy
	// (--var GIT_SHA:<sha>) and release tooling reads it to tell which commit
	// is live. Answered
	// on every host role before tenant resolution so an unprovisioned or
	// unresolvable tenant still reports what code it runs.
	if (url.pathname === "/health") {
		return withSecurityHeaders(
			Response.json({
				status: "ok",
				deployedSha: String(env.GIT_SHA || "unknown"),
			}),
		);
	}
	// authz: public — bare 307 redirect to the central launcher login; carries no session or tenant data.
	if (tenant.kind === "tenant" && url.pathname === "/cli/login") {
		const launcher = new URL(
			"/cli/login",
			env.OS_URL ?? "https://os.tedix.dev",
		);
		launcher.search = url.search;
		return withSecurityHeaders(Response.redirect(launcher, 307));
	}
	// tenant.kind === "launcher" (os.tedix.dev) resolves no tenant and falls
	// through to asset serving below — it is the central login/launcher surface.
	let hostTenantId: string | null = null;
	let hostOrganizationId: string | null = null;
	let oidcOrganization = false;
	if (tenant.kind === "tenant" && env.API_SERVICE) {
		const resolution =
			customResolution ?? (await resolveWithCache(env, tenant.slug, resolver));
		if (resolution === "unavailable") {
			return tenantResolutionUnavailable(request);
		}
		if (!resolution.provisioned) {
			return refuse(404, "No Tedix OS organization at this hostname.");
		}
		oidcOrganization = resolution.identityProvider === "oidc";
		hostOrganizationId = resolution.organizationId ?? null;
		hostTenantId = oidcOrganization
			? (resolution.organizationId ?? null)
			: (resolution.descopeTenantId ?? null);
		if (!hostTenantId) {
			return refuse(
				503,
				"This Tedix OS organization has no authentication tenant.",
			);
		}
	}

	const tenantResolvedAt = performance.now();
	const agentGateway =
		tenant.kind === "tenant" && hostOrganizationId && env.MCP_SERVICE
			? {
					service: env.MCP_SERVICE,
					tenantSlug: tenant.slug,
					organizationId: hostOrganizationId,
				}
			: undefined;

	const protectedResource =
		url.pathname === "/.well-known/oauth-protected-resource";
	// authz: public — only the host organization's explicitly published discovery fields.
	if (url.pathname === "/.well-known/poppy.json" || protectedResource) {
		const headers = { "Cache-Control": "no-store" };
		if (request.method !== "GET" && request.method !== "HEAD")
			return new Response(null, {
				status: 405,
				headers: { ...headers, Allow: "GET, HEAD" },
			});
		if (!hostOrganizationId || !env.API_SERVICE)
			return refuse(404, "No discovery document at this hostname.");
		try {
			const document = await callRpc<
				| import("@tedix/api-contract/schemas/organization-discovery").PersonalAgentDiscovery
				| null
			>(
				"osTenant/personalAgentDiscovery",
				{ organizationId: hostOrganizationId, hostname: url.hostname },
				{
					apiUrl: "https://api",
					fetch: serviceBindingFetch(env.API_SERVICE),
					headers: { "X-Service-Binding": "true" },
					timeoutMs: 5_000,
					retry: 0,
				},
			);
			if (!document)
				return refuse(404, "No discovery document at this hostname.");
			const issuer = document.auth.issuer;
			if (protectedResource && !issuer)
				return refuse(404, "No protected resource at this hostname.");
			const body = protectedResource
				? {
						resource: `https://${document.organization.domain.toLowerCase()}`,
						authorization_servers: [issuer],
					}
				: document;
			return withSecurityHeaders(
				new Response(request.method === "HEAD" ? null : JSON.stringify(body), {
					headers: {
						...headers,
						"Content-Type": "application/json; charset=utf-8",
					},
				}),
			);
		} catch {
			return tenantResolutionUnavailable(request);
		}
	}
	// authz: public — unknown metadata paths return no tenant or session data.
	if (url.pathname.startsWith("/.well-known/")) {
		return refuse(404, "No well-known resource at this path.");
	}

	// authz: restricted console reads; the API verifies tedi grants and the
	// tenant's MCP edge verifies the runner's own credential and read permissions.
	if (
		url.pathname === "/tedi-console" ||
		url.pathname === "/tedi-console/session"
	)
		return handleTediConsole(
			request,
			env.API_SERVICE,
			hostTenantId,
			agentGateway,
		);
	// Agent access uses a separate gateway path. Never translate the bearer
	// into a human cookie or let an agent request fall through to a human RPC.
	const authorization = request.headers.get("Authorization");
	const agentClaims = authorization ? agentBrowserClaims(authorization) : null;
	const configuredFixture = agentClaims
		? parseAgentAppFixture(env.TEDIX_AGENT_BROWSER_APP_FIXTURE)
		: null;
	const appFixture =
		configuredFixture?.organizationId === hostOrganizationId
			? configuredFixture
			: null;
	const chatDocument =
		(url.pathname === "/chat" || url.pathname === "/chat/") &&
		isDocumentNavigation(request);
	const sidebarPage = isDocumentNavigation(request)
		? agentSidebarDocument(url)
		: null;
	const workspacePage = isDocumentNavigation(request)
		? agentWorkspaceDocument(url)
		: null;
	const pageDocument = sidebarPage
		? { sidebar: sidebarPage }
		: workspacePage
			? { workspaceId: workspacePage }
			: !isDocumentNavigation(request)
				? null
				: agentPaymentsDocument(url)
					? ({ payments: true } as const)
					: agentBillingDocument(url)
						? ({ billing: true } as const)
						: agentConnectedAgentsDocument(url)
							? ({ connectedAgents: true } as const)
							: agentTeamDocument(url)
								? ({ team: true } as const)
								: agentAppDocument(url, appFixture);
	const agentDocument = Boolean(
		agentClaims &&
		agentGateway &&
		matchesAgentBrowserGateway(agentClaims, agentGateway) &&
		(chatDocument ||
			pageDocument ||
			(isAgentWorkDocument(url) && isDocumentNavigation(request))),
	);
	let agentDocumentExecutionId: string | null = null;
	if (url.pathname === AGENT_BROWSER_CHAT_PATH) {
		if (!authorization || !agentClaims)
			return refuse(401, "A verified agent session is required.");
		return withSecurityHeaders(
			await handleAgentBrowserChat(request, authorization, agentGateway),
		);
	}
	if (authorization && agentClaims) {
		const response = chatDocument
			? await handleAgentBrowserChat(
					request,
					authorization,
					agentGateway,
					"document",
				)
			: pageDocument || isAgentPageRequest(url, appFixture)
				? await handleAgentBrowserPage(
						request,
						url,
						authorization,
						agentClaims,
						agentGateway,
						pageDocument,
						appFixture,
					)
				: await handleAgentBrowserWork(
						request,
						url,
						authorization,
						agentClaims,
						agentGateway,
						agentDocument,
					);
		if (
			response.status === 403 &&
			url.pathname === "/auth/session-broker/status" &&
			request.method === "GET"
		)
			return withSecurityHeaders(
				await handleAgentBrowserChat(
					request,
					authorization,
					agentGateway,
					"session",
				),
			);
		if (!agentDocument || !response.ok) return withSecurityHeaders(response);
		agentDocumentExecutionId = response.headers.get(
			"X-Tedix-Gateway-Execution-Id",
		);
	}
	// authz: public — the shared WebMCP bridge script. The
	// zone-level toggle is off, so this Worker serves the @tedix/webmcp-core
	// bridge itself; the script is static, identical for every caller, and
	// holds no authority — the /mcp relay it talks to authenticates per call.
	// Served after the provisioning gate so an unprovisioned slug still 404s.
	if (url.pathname === WEBMCP_BRIDGE_PATH && servesWebMcpBridge(tenant.kind)) {
		return webMcpBridgeResponse(request, withSecurityHeaders);
	}

	// The frontend error sink is deliberately open to any browser that can load
	// the shell: a fatal first-render failure or a broken session is exactly the
	// class of defect worth reporting, and requiring a product session would
	// silently drop it. Nothing is read from the report and nothing is stored;
	// the endpoint bounds the body, allowlists the shape, and sheds its own
	// logging above a per-isolate rate, so it cannot become a write amplifier.
	// The signed-in subject is stamped here from the host-only session cookie,
	// never accepted from the body.
	// authz: public — frontend error sink; must accept reports from a browser with no working session.
	if (url.pathname === OS_CLIENT_ERROR_PATH) {
		return withSecurityHeaders(
			await clientErrorIngest.handle(request, {
				tenant: tenant.kind === "tenant" ? tenant.slug : tenant.kind,
				deployedSha: String(env.GIT_SHA || "unknown"),
				reportedUserId: reportedUserIdFromSession(request),
			}),
		);
	}

	// WebMCP invocation telemetry: same posture as the client-error sink above
	// — open to shell-bearing browsers because nothing sensitive is carried.
	// The batch is tool names, scope keys, outcome classes, and durations;
	// never arguments, results, or user content. Nothing is read from it and
	// nothing is stored; the handler bounds the body, allowlists the exact
	// shape, and sheds its own logging above a per-isolate rate, so it cannot
	// become a write amplifier.
	// authz: public — bounded observability sink; a report grants nothing and requiring a session would drop the tail of a dying tab.
	if (url.pathname === WEBMCP_TELEMETRY_PATH) {
		return withSecurityHeaders(
			await webMcpTelemetryIngest.handle(request, {
				tenant: tenant.kind === "tenant" ? tenant.slug : tenant.kind,
				deployedSha: String(env.GIT_SHA || "unknown"),
			}),
		);
	}

	if (oidcOrganization && hostTenantId && env.API_SERVICE) {
		const { handleOidcBroker } = await import("./auth/oidc");
		const result = await handleOidcBroker(
			request,
			env.API_SERVICE,
			hostTenantId,
		);
		if (result) return withSecurityHeaders(result);
	}
	// authz: public — OIDC protocol; API validates correlation, signature and active membership.
	if (url.pathname.startsWith("/auth/oidc/") && env.API_SERVICE) {
		const { proxyOidcProtocol } = await import("./auth/oidc");
		return withSecurityHeaders(
			await proxyOidcProtocol(request, env.API_SERVICE, hostTenantId),
		);
	}
	// authz: public — desktop app sign-in: the handler itself verifies the browser's own product session and a same-origin confirmation before it asks for a code.
	if (url.pathname === "/auth/desktop/sign-in") {
		const { handleDesktopSignIn } = await import("./auth/desktop-sign-in");
		const desktopSignIn = await handleDesktopSignIn(request, env);
		if (desktopSignIn) return withSecurityHeaders(desktopSignIn);
	}
	// authz: public — desktop app sign-in from the command-line tool's login: the API checks that bearer token before it makes a code.
	if (url.pathname === "/auth/desktop/cli-sign-in") {
		const { handleDesktopCliSignIn } = await import("./auth/desktop-sign-in");
		return withSecurityHeaders(await handleDesktopCliSignIn(request, env));
	}
	const brokerResponse = await handleOsSessionBroker(
		request,
		env,
		tenant,
		hostTenantId,
		customResolution?.organizationId && hostTenantId
			? {
					organizationId: customResolution.organizationId,
					tenantId: hostTenantId,
				}
			: undefined,
	);
	if (brokerResponse) {
		return withSecurityHeaders(
			brokerResponse,
			isOsRenewalCallback(request) && brokerResponse.status === 200
				? "SAMEORIGIN"
				: "DENY",
		);
	}
	if (url.pathname === DESCOPE_OUTBOUND_BRIDGE_PATH) {
		const authenticated = withBrokerApiSession(
			new Request(request.url, { headers: request.headers }),
			OS_BROKER_SESSION_COOKIE,
		);
		if (!authenticated) return refuse(401, "Authentication required.");
		return withSecurityHeaders(
			await handleDescopeOutboundConnect(request, env, hostTenantId),
		);
	}

	const apiResponse = await handleApiRequest({
		request,
		env,
		url,
		tenant,
		hostTenantId,
		oidcOrganization,
		startedAt,
		tenantResolvedAt,
	});
	if (apiResponse) return apiResponse;

	if (url.pathname.startsWith("/collab/")) {
		const authenticated =
			withLocalDemoAuthorization(request, env) ??
			withCollabSession(request, env, hostTenantId);
		if (!authenticated) return refuse(401, "Authentication required.");
		return handleCollabUpgrade(authenticated, env, url, tenant, hostTenantId);
	}

	const chatWorkspaceId = parseWorkspaceChatPath(url.pathname);
	if (chatWorkspaceId !== null) {
		const authenticated =
			withLocalDemoAuthorization(request, env) ??
			withCollabSession(request, env, hostTenantId);
		if (!authenticated) return refuse(401, "Authentication required.");
		return handleWorkspaceChatUpgrade(
			authenticated,
			env,
			chatWorkspaceId,
			tenant,
			hostTenantId,
			hostOrganizationId,
			url.searchParams.get("after"),
			url.searchParams.get("conversation"),
			resolver,
			tenantResolvedAt - startedAt,
			url.searchParams.get("inspect") === "1",
		);
	}

	// Cap'n Web: a browser-session projection over the same kernelRuntime
	// handlers the oRPC surface uses — no browser-only business verb. This is
	// the only event transport (there is no SSE fallback lane; a browser that
	// cannot establish it degrades to visible polling client-side).
	//
	// There is no feature flag. Every guard is server-side: a provisioned tenant host, an authenticated session, and
	// (inside mountCapnChat) a same-origin upgrade the caller's own credentials
	// can authorize in the host tenant, under payload and depth limits.
	//
	// The local-demo escape mirrors `/collab`: zero-account local development
	// (loopback + demo project + TEDIX_LOCAL_DEMO_ENABLED) authorizes with the
	// deterministic local bearer, which mountCapnChat forwards ONLY in this
	// mode — see the host-binding note in capnweb/mount.ts.
	if (url.pathname === CAPN_ROUTE_PATH) {
		const localDemo = isLocalDemoOrigin(request, env);
		if (tenant.kind !== "tenant" && !localDemo) {
			return refuse(404, "No Tedix OS organization at this hostname.");
		}
		const { mountCapnChat } = await import("./capnweb/mount");
		const authenticated = localDemo
			? withLocalDemoAuthorization(request, env)
			: withBrokerApiSession(
					request,
					OS_BROKER_SESSION_COOKIE,
					false,
					hostTenantId,
				);
		if (!authenticated) return refuse(401, "Authentication required.");
		return mountCapnChat(authenticated, env, hostTenantId, { localDemo });
	}

	const bridgeResponse = await handleMcpBridgeRequest(
		request,
		env,
		url,
		tenant,
		hostTenantId,
	);
	if (bridgeResponse) return bridgeResponse;

	return serveOsAsset({
		request,
		env,
		url,
		tenant,
		hostTenantId,
		oidcOrganization,
		agentDocument,
		agentDocumentExecutionId,
		customSlug: customResolution?.slug ?? undefined,
	});
}

// The runtime invokes fetch(request, env, executionContext); the wrapper keeps
// the third argument from shadowing handleOsRequest's injectable resolver.
export default {
	fetch: (request: Request, env: OsRouterEnv) => handleOsRequest(request, env),
};

// Durable Object class for the COLLAB_ROOM binding.
export { CollabRoom } from "./collab/room";
