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
	RpcCallError,
	serviceBindingFetch,
} from "@tedix/api-client/internal";
import { validateToken } from "@tedix/auth/jwt";
import { releaseManifest } from "@tedix/api-contract/utils/release-manifest";
import { OS_WORKSPACE_INSPECTION_HEADER } from "@tedix/api-contract/schemas/os-workspace-inspections";
import { AGENT_BROWSER_CHAT_PATH } from "@tedix/api-contract/schemas/agent-browser-chat";
import { OIDC_SESSION_COOKIE } from "@tedix/auth/oidc-cookies";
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
	agentWorkspaceDocument,
	handleAgentBrowserPage,
	isAgentPageRequest,
	parseAgentAppFixture,
} from "./auth/agent-browser-pages";
import { handleTediConsole } from "./auth/tedi-console";
import {
	decodeUnverifiedJwtClaims,
	DESCOPE_SESSION_COOKIE,
} from "@tedix/auth/web";
import {
	isLocalDemoProject,
	isLoopbackUrl,
	LOCAL_DEMO_ORGANIZATION_ID,
	LOCAL_DEMO_TOKEN,
} from "@tedix/auth/local-demo";
import {
	canonicalizeProductSessionCookieHeader,
	resolveProductSession,
} from "@tedix/auth/product-session-broker";
import { resolveOsTenant } from "@/shared/os-tenant";
import {
	fetchSharePreview,
	injectSharePreview,
	SHARE_PREVIEW_IMAGE_PATH,
} from "./share-preview";
import { applyInboundTrustHeaderHygiene } from "@tedix/worker-kit/request-auth";
import { readTextCapped } from "@tedix/worker-kit/capped-body";
import { handleCliOAuthRelay } from "./auth/cli-oauth-relay";
import {
	CLI_BROKER_SESSION_COOKIE,
	handleOsSessionBroker,
	isOsRenewalCallback,
	OS_BROKER_SESSION_COOKIE,
	type OsSessionBrokerEnv,
} from "./auth/session-broker";
import { CAPN_ROUTE_PATH } from "./capnweb/contract";
import { COLLAB_PRESENCE_HEADER } from "./collab/presence";
import { parseWorkspaceChatPath } from "./lib/workspace-chat-protocol";
import {
	RepositoryCandidateDescriptorSchema,
	type RepositoryCandidateDescriptor,
} from "@tedix/api-contract/schemas/repository-candidate";
import {
	repositoryCandidateDocKey,
	repositoryCandidateRoomName,
} from "@tedix/api-contract/utils/repository-candidate";
import { appDraftRoomName } from "@tedix/api-contract/utils/app-draft-room";
import {
	authenticateCollabPresence,
	isPlaceholderPresenceName,
	localCollabPresence,
} from "./collab/worker-presence";
import { createOsClientErrorIngest } from "./lib/error-reporting/ingest";
import { OS_CLIENT_ERROR_PATH } from "./lib/error-reporting/report";
import { WEBMCP_TELEMETRY_PATH } from "./lib/webmcp/telemetry";
import { createWebMcpTelemetryIngest } from "./lib/webmcp/telemetry-ingest";
import { handleOAuthClientMetadata } from "./oauth-client-metadata";
import {
	injectWebMcpBridge,
	servesWebMcpBridge,
	WEBMCP_BRIDGE_PATH,
	webMcpBridgeResponse,
} from "./webmcp/bridge-injection";
import {
	handleWidgetMcp,
	handleWidgetResource,
	type WidgetProxyFetch,
	type WidgetServiceIdentity,
} from "./widgets/proxy";
import { base64UrlEncode } from "@tedix/auth/utils";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";

/**
 * Kept only on the Worker-side request between product-session normalization
 * and the collaboration presence projection. It must never leave for the DO.
 */
const COLLAB_VERIFIED_SESSION_HEADER = "X-Tedix-Collab-Verified-Session";

/** Structural slice of a Durable Object namespace so tests stay DOM-lib clean. */
export interface CollabRoomNamespace {
	idFromName(name: string): unknown;
	get(id: unknown): { fetch(request: Request): Promise<Response> };
}

export interface OsRouterEnv extends OsSessionBrokerEnv {
	readonly ASSETS: { fetch(request: Request): Promise<Response> };
	/**
	 * Service binding to apps/api. Present in every deployed environment;
	 * absent only in the zero-account local lane, where every slug is a local
	 * fake tenant and provisioning is not enforced.
	 */
	readonly API_SERVICE?: FetcherLike;
	/** Collaborative-editing rooms; absent in the zero-account local lane. */
	readonly COLLAB_ROOM?: CollabRoomNamespace;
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
	 * Service binding to the workspace objects worker (`apps/workspace-do`,
	 * entrypoint `InternalEntrypoint`): `/workspace/{id}/chat` upgrades are
	 * forwarded to its `/subscribe` after this Worker authorized the caller.
	 * Absent on the zero-account local lane, which forwards to the mock object
	 * at `LOCAL_WORKSPACE_OBJECT_URL` instead.
	 */
	readonly WORKSPACE_RUNTIME?: FetcherLike;
	/** Release sha stamped by deploy:production; "unknown" outside a deploy. */
	readonly GIT_SHA?: string;
	readonly RELEASE_REPOSITORY?: string;
	readonly SHIP_RUN_ID?: string;
}

const DESCOPE_OUTBOUND_BRIDGE_PATH = "/auth/descope/v1/outbound/oauth/connect";
/** The share-link guest's document and the API calls it makes without an account. */
const GUEST_DOCUMENT_PATH = "/guest";
/**
 * A permanent share address: `/s/<22-char id>`, with an optional readable
 * suffix that is ignored. The page mounts for a signed-out visitor; the open
 * call decides whether the link needs a signed-in person.
 */
const SHARE_DOCUMENT_PATH = /^\/s\/([A-Za-z0-9]{22})(?:\/[^/]*)?$/;
/** `/s/<id>?sign-in`: the share page asking for this host's sign-in. */
const SHARE_SIGN_IN_PARAM = "sign-in";
const GUEST_SHARE_API_PATH =
	/^\/api\/os-shared\/(?:open|redeem|session|output|file|email\/(?:request|verify)|app\/(?:open|call|read|save|changes|revision|image))$/;
/** A shared document's file bytes: a signed, session-bound GET a `<video>` can range over. */
const GUEST_SHARE_FILE_PATH =
	/^\/api\/os-shared\/file\/[0-9a-f-]{36}\/[A-Za-z0-9_-]{1,100}$/;
/**
 * Workspace-file part uploads proxied same-origin: the HMAC `exp`/`sig`
 * capability minted by requestFileUpload is the credential, verified by
 * apps/api exactly as on the API origin. The browser sends no session cookie
 * (`credentials: "omit"`), so these PUTs pass without a product session.
 */
const WORKSPACE_FILE_UPLOAD_API_PATH = /^\/api\/workspace-file-uploads\//;
/**
 * The share calls that may carry the visitor's own host session: an
 * `organization` or `invited` link needs to know who is opening it. The app
 * calls never do; their share session is the only credential.
 */
const RECIPIENT_SHARE_API_PATH =
	/^\/api\/os-shared\/(?:open|redeem|session|output|file)$/;
/** A gallery blueprint's shareable landing page and the one public read it makes. */
const BLUEPRINT_DOCUMENT_PATH = /^\/blueprint\/[0-9a-f-]{36}$/i;
const PUBLIC_BLUEPRINT_API_PATH = /^\/api\/public\/blueprints\/[0-9a-f-]{36}$/i;
/**
 * Launcher APIs a signed Descope session may call before any product cookie
 * exists: invitation acceptance, and the OAuth consent page's workspace list
 * and consent staging (`tedix login` from a browser with no Tedix session).
 * Each handler binds its result to the verified bearer subject.
 */
const DESCOPE_SESSION_LAUNCHER_API_PATHS = new Set([
	"/api/rpc/members/acceptInvitation",
	"/api/rpc/directory/listMyWorkspaces",
	"/api/rpc/organizations/stageMultiOrgMcpConsent",
	"/api/rpc/organizations/getMcpConsentOptions",
]);
const OUTBOUND_APP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

/**
 * An outbound-connect intent never exchanges a product session code, but the
 * broker contract still requires an unpredictable correlation digest. Keep the
 * raw random value out of the request, URL, and durable intent state.
 */
async function randomOutboundStateHash(): Promise<string> {
	const state = new Uint8Array(32);
	crypto.getRandomValues(state);
	const digest = await crypto.subtle.digest("SHA-256", state);
	return `sha256-${base64UrlEncode(new Uint8Array(digest))}`;
}

type OutboundConnectBody = {
	appId: string;
	connectionInstanceId?: string;
	tenantId?: string;
	tenantLevel?: boolean;
	options?: { redirectUrl?: string; scopes?: string[] };
};

async function handleDescopeOutboundConnect(
	request: Request,
	env: OsRouterEnv,
	hostTenantId: string | null,
): Promise<Response> {
	if (request.method !== "POST" || !hostTenantId) {
		return refuse(
			404,
			"Outbound connections are available on organization hosts only.",
		);
	}
	if (!env.DESCOPE_PROJECT_ID) {
		return refuse(503, "Outbound connection identity is unavailable.");
	}
	const session = resolveProductSession(
		request.headers.get("Cookie"),
		OS_BROKER_SESSION_COOKIE,
	);
	if (!session || !productSessionMatchesTenant(session, hostTenantId)) {
		return refuse(401, "Authentication required.");
	}
	let body: OutboundConnectBody;
	try {
		body = (await request.json()) as OutboundConnectBody;
	} catch {
		return refuse(400, "Malformed outbound connection request.");
	}
	if (!OUTBOUND_APP_ID_PATTERN.test(body.appId)) {
		return refuse(400, "Invalid outbound application id.");
	}
	const tenantLevel = body.tenantLevel === true;
	if (tenantLevel && body.tenantId !== hostTenantId) {
		return refuse(
			403,
			"Tenant connection target does not match this organization.",
		);
	}
	if (tenantLevel) {
		if (!env.API_SERVICE) {
			return refuse(503, "Connection authorization is unavailable.");
		}
		const cookie = canonicalizeProductSessionCookieHeader(
			request.headers.get("Cookie"),
			OS_BROKER_SESSION_COOKIE,
		);
		try {
			const context = await callRpc<{
				authority: { permissions: string[] };
			}>(
				"userSettings/getContext",
				{},
				{
					apiUrl: "https://api",
					fetch: serviceBindingFetch(env.API_SERVICE),
					headers: {
						Cookie: cookie ?? "",
						"X-Tedix-Tenant-Id": hostTenantId,
					},
					timeoutMs: 5_000,
				},
			);
			if (!context.authority.permissions.includes("integrations:manage")) {
				return refuse(
					403,
					"Managing organization connections requires permission.",
				);
			}
		} catch {
			return refuse(
				403,
				"Managing organization connections requires permission.",
			);
		}
	}
	const redirectUrl = body.options?.redirectUrl;
	try {
		if (
			!redirectUrl ||
			new URL(redirectUrl).origin !== new URL(request.url).origin
		) {
			return refuse(400, "Invalid outbound connection callback.");
		}
	} catch {
		return refuse(400, "Invalid outbound connection callback.");
	}
	if (!env.OS_SESSION_BROKER) {
		return refuse(503, "Outbound connection broker is unavailable.");
	}
	// Descope's REST connect endpoint requires a refresh JWT. Product hosts
	// deliberately receive only a scoped session JWT, so the browser makes a
	// top-level handoff to auth.tedix.dev; that host alone holds the refresh
	// cookie and starts the external provider flow.
	let externalIdentifier: string | undefined;
	let outboundUserId: string | undefined;
	let scopes = body.options?.scopes;
	if (
		scopes !== undefined &&
		(!Array.isArray(scopes) ||
			scopes.length > 100 ||
			!scopes.every(
				(scope) =>
					typeof scope === "string" && scope.length > 0 && scope.length <= 2048,
			))
	)
		return refuse(400, "Invalid consent scopes.");
	if (body.connectionInstanceId !== undefined) {
		if (!env.API_SERVICE)
			return refuse(503, "Account verification is unavailable.");
		try {
			const prepared = await callRpc<{
				externalIdentifier: string;
				userId: string;
				scopes: string[];
			}>(
				"connections/preparePersonalConnection",
				{
					appId: body.appId,
					connectionInstanceId: body.connectionInstanceId,
					scope: tenantLevel ? "tenant" : "user",
					scopes,
				},
				{
					apiUrl: "https://api",
					fetch: serviceBindingFetch(env.API_SERVICE),
					headers: {
						Cookie:
							canonicalizeProductSessionCookieHeader(
								request.headers.get("Cookie"),
								OS_BROKER_SESSION_COOKIE,
							) ?? "",
						"X-Tedix-Tenant-Id": hostTenantId,
					},
					timeoutMs: 5000,
				},
			);
			externalIdentifier = prepared.externalIdentifier;
			outboundUserId = prepared.userId;
			scopes = prepared.scopes;
		} catch {
			return refuse(
				403,
				"This account is not available to you in this organization.",
			);
		}
	}
	const handoff = await env.OS_SESSION_BROKER.createIntent({
		operation: "outbound_connect",
		outboundAppId: body.appId,
		...(scopes?.length ? { outboundScopes: scopes } : {}),
		...(externalIdentifier
			? { outboundExternalIdentifier: externalIdentifier }
			: {}),
		...(outboundUserId ? { outboundUserId } : {}),
		redirectPath: "/oauth/callback",
		stateHash: await randomOutboundStateHash(),
		targetOrigin: new URL(request.url).origin,
		tenantId: tenantLevel ? hostTenantId : null,
	});
	return Response.json(
		{ url: handoff.authorizeUrl },
		{ headers: { "Cache-Control": "no-store" } },
	);
}

export interface TenantResolution {
	provisioned: boolean;
	organizationId?: string | null;
	identityProvider?: "oidc";
	/**
	 * The host org's Descope tenant id. The proxy asserts it as
	 * `X-Tedix-Tenant-Id` on every forwarded request so the HOSTNAME decides
	 * the organization context — never whichever tenant the caller's session
	 * happens to have selected. apps/api independently proves the caller's
	 * membership in the asserted tenant and fails closed on a mismatch.
	 */
	descopeTenantId?: string | null;
}

export type TenantResolver = (
	env: OsRouterEnv,
	slug: string,
) => Promise<TenantResolution>;

type CollabGadgetDetail = { gadget: { workspaceId: string } };

type CollabOutputDetail = { output: { workspaceId: string | null } };

type WorkspacePresenceIdentity = {
	workspaceId: string;
	displayName: string;
	/** `inspect` only on the chat socket, whose object then refuses every write. */
	role: "owner" | "build" | "use" | "inspect";
	/** The signed-in person's id, once the presence read returns it. */
	userId?: string;
};

/** Provisioned answers are stable; unprovisioned slugs re-check sooner so a fresh activation propagates fast. */
const PROVISIONED_TTL_SECONDS = 300;
const UNPROVISIONED_TTL_SECONDS = 60;

export const resolveTenantViaApi: TenantResolver = async (env, slug) => {
	if (!env.API_SERVICE) {
		throw new Error("API_SERVICE binding is absent");
	}
	const result = await callRpc<TenantResolution>(
		"osTenant/resolve",
		{ slug },
		{
			apiUrl: "https://api",
			fetch: serviceBindingFetch(env.API_SERVICE),
			headers: { "X-Service-Binding": "true" },
			timeoutMs: 5_000,
			// Read-only resolution; one retry covers a transient binding hiccup.
			retry: 1,
		},
	);
	return {
		provisioned: result.provisioned === true,
		organizationId: result.organizationId ?? null,
		...(result.identityProvider
			? { identityProvider: result.identityProvider }
			: {}),
		descopeTenantId: result.descopeTenantId ?? null,
	};
};

function resolutionCache(): Cache | undefined {
	return (globalThis as { caches?: { default?: Cache } }).caches?.default;
}

function resolutionCacheKey(slug: string): Request {
	return new Request(`https://tenant-resolve.tedix-os.internal/${slug}`);
}

async function resolveWithCache(
	env: OsRouterEnv,
	slug: string,
	resolver: TenantResolver,
): Promise<TenantResolution | "unavailable"> {
	const cache = resolutionCache();
	const key = resolutionCacheKey(slug);
	if (cache) {
		try {
			const hit = await cache.match(key);
			if (hit) return (await hit.json()) as TenantResolution;
		} catch {
			console.error(
				"OS tenant resolution cache read failed; checking the API.",
			);
		}
	}
	try {
		const resolution = await resolver(env, slug);
		if (cache) {
			const ttl = resolution.provisioned
				? PROVISIONED_TTL_SECONDS
				: UNPROVISIONED_TTL_SECONDS;
			try {
				await cache.put(
					key,
					new Response(JSON.stringify(resolution), {
						headers: {
							"Content-Type": "application/json",
							"Cache-Control": `max-age=${ttl}`,
						},
					}),
				);
			} catch {
				console.error("OS tenant resolution cache write failed.");
			}
		}
		return resolution;
	} catch (error) {
		console.error(
			`OS tenant resolution failed for slug "${slug}": ${(error as Error).message}`,
		);
		return "unavailable";
	}
}

/**
 * Applied to every response, including asset hits. `public/_headers` covers
 * only assets served directly, which is no longer the path requests take.
 */
const SECURITY_HEADERS: readonly (readonly [string, string])[] = [
	["X-Content-Type-Options", "nosniff"],
	["X-Frame-Options", "DENY"],
	["Referrer-Policy", "strict-origin-when-cross-origin"],
	["X-Robots-Tag", "noindex, nofollow, noarchive"],
	["Cache-Control", "private, no-store"],
];

function withSecurityHeaders(
	response: Response,
	framePolicy: "DENY" | "SAMEORIGIN" = "DENY",
): Response {
	// Worker-owned responses have mutable headers. Keep them intact so the
	// runtime's distinct Set-Cookie fields survive; reconstructing a Headers
	// object can coalesce those fields at the edge and silently discard all but
	// one browser cookie. Asset/fetch responses may be immutable, so clone only
	// on that path.
	try {
		for (const [name, value] of SECURITY_HEADERS) {
			response.headers.set(
				name,
				name === "X-Frame-Options" ? framePolicy : value,
			);
		}
		if (framePolicy === "SAMEORIGIN") {
			response.headers.set("Content-Security-Policy", "frame-ancestors 'self'");
		}
		return response;
	} catch {
		const headers = new Headers(response.headers);
		for (const [name, value] of SECURITY_HEADERS) {
			headers.set(name, name === "X-Frame-Options" ? framePolicy : value);
		}
		if (framePolicy === "SAMEORIGIN") {
			headers.set("Content-Security-Policy", "frame-ancestors 'self'");
		}
		return new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers,
		});
	}
}

function isDocumentNavigation(request: Request): boolean {
	if (request.method !== "GET" && request.method !== "HEAD") return false;
	return (
		request.headers.get("Sec-Fetch-Dest") === "document" ||
		(request.headers.get("Accept") ?? "").includes("text/html")
	);
}

function refuse(status: number, reason: string): Response {
	return withSecurityHeaders(
		new Response(`${reason}\n`, {
			status,
			headers: { "Content-Type": "text/plain; charset=utf-8" },
		}),
	);
}

/** A routing outage stays closed, but documents can recover without a blank shell. */
function tenantResolutionUnavailable(request: Request): Response {
	const requestId = crypto.randomUUID();
	const url = new URL(request.url);
	console.error("OS tenant resolution unavailable", {
		requestId,
		hostname: url.hostname,
	});
	const reason = `Tenant resolution is temporarily unavailable. Reference: ${requestId}`;
	const document =
		isDocumentNavigation(request) && !isOrpcTransportPath(url.pathname);
	const response = document
		? withSecurityHeaders(
				new Response(
					request.method === "HEAD"
						? null
						: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Organization temporarily unavailable</title>
<style>body{font:1rem/1.5 system-ui,sans-serif;margin:0;padding:24px;min-height:80vh;display:grid;place-items:center;background:#fafafa;color:#202020}main{max-width:36rem}h1{font-size:1.5rem}a{display:inline-block;padding:12px 20px;border:1px solid currentColor;border-radius:8px;color:inherit}small{display:block;margin-top:24px;overflow-wrap:anywhere}@media(prefers-color-scheme:dark){body{background:#181818;color:#eee}}</style>
</head><body><main><h1>Organization temporarily unavailable</h1>
<p>We couldn’t load this organization. Please wait a moment, then try again.</p>
<a href="">Try again</a><small>Reference: ${requestId}</small></main></body></html>`,
					{
						status: 503,
						headers: {
							"Content-Type": "text/html; charset=utf-8",
							"Content-Security-Policy":
								"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
						},
					},
				),
			)
		: refuseApi(url, 503, "SERVICE_UNAVAILABLE", reason);
	response.headers.set("Retry-After", "5");
	response.headers.set("X-Request-Id", requestId);
	return response;
}

/** The oRPC transport paths this Worker proxies. */
function isOrpcTransportPath(pathname: string): boolean {
	return (
		pathname.startsWith("/api/rpc/") || pathname.startsWith("/cli/api/rpc/")
	);
}

function isKernelVoiceTranscriptionPath(pathname: string): boolean {
	return pathname === "/api/kernel/voice/transcribe";
}

/**
 * Refuse an API request in the shape its CLIENT can actually parse.
 *
 * `/api/rpc/*` is an oRPC transport: the client parses the body as an oRPC
 * error envelope. A `text/plain` refusal therefore never reaches the caller as
 * its reason — it surfaces as "Malformed Orpc Error Response", so a 401, a 404
 * and a 503 all look identical and unactionable.
 *
 * That masking has real cost. A broken cookie handoff on the first-organization
 * bootstrap presented to the user only as a generic `session_unavailable`
 * redirect, because the 401 this Worker returned could not be read by the
 * caller that had to report it.
 *
 * The envelope mirrors what `apps/api` itself returns for the same condition —
 * verified against a live 401 from `api.tedix.dev`, which is
 * `{"json":{"defined":true,"code":"UNAUTHORIZED","message":…}}` —
 * so the client parses a proxy refusal exactly as it parses an origin one.
 */
function refuseApi(
	url: URL,
	status: number,
	code: string,
	reason: string,
): Response {
	if (!isOrpcTransportPath(url.pathname)) return refuse(status, reason);
	return withSecurityHeaders(
		new Response(
			JSON.stringify({
				json: { defined: true, code, message: reason },
			}),
			{
				status,
				headers: { "Content-Type": "application/json; charset=utf-8" },
			},
		),
	);
}

function withBrokerApiSession(
	request: Request,
	productCookie: string,
	allowInitialDescopeSession = false,
	requiredTenantId: string | null = null,
): Request | null {
	const productSession = resolveProductSession(
		request.headers.get("Cookie"),
		productCookie,
	);
	if (
		requiredTenantId !== null &&
		!productSessionMatchesTenant(productSession, requiredTenantId)
	) {
		return null;
	}
	const cookie = canonicalizeProductSessionCookieHeader(
		request.headers.get("Cookie"),
		productCookie,
	);
	if (!cookie) {
		const authorization = request.headers.get("Authorization");
		if (
			!allowInitialDescopeSession ||
			!authorization?.startsWith("Bearer ") ||
			authorization.length <= "Bearer ".length
		) {
			return null;
		}
		// The canonical API validates the signed Descope JWT and binds every
		// bootstrap mutation to its subject. This bearer fallback exists only
		// while the just-completed flow has the token in memory but has not yet
		// materialized the host-only DS cookie.
		const headers = new Headers(request.headers);
		headers.delete("Cookie");
		return new Request(request, { headers });
	}
	const headers = new Headers(request.headers);
	headers.delete("Authorization");
	headers.set("Cookie", cookie);
	return new Request(request, { headers });
}

/**
 * The one cookie that identifies a share recipient to apps/api: an OIDC
 * organization's own session under its own name, or this host's product
 * session as `DS` when it was minted for this tenant. Nothing else is
 * forwarded, so a session for another organization never reaches the API.
 */
function hostRecipientSessionCookie(
	cookieHeader: string | null,
	hostTenantId: string,
	oidcOrganization: boolean,
): string | null {
	if (oidcOrganization) {
		const session = resolveProductSession(cookieHeader, OIDC_SESSION_COOKIE);
		return session
			? `${OIDC_SESSION_COOKIE}=${encodeURIComponent(session)}`
			: null;
	}
	const session = resolveProductSession(cookieHeader, OS_BROKER_SESSION_COOKIE);
	return session && productSessionMatchesTenant(session, hostTenantId)
		? `DS=${encodeURIComponent(session)}`
		: null;
}

/** Routing hint only; apps/api still verifies the signature and membership. */
function productSessionMatchesTenant(
	session: string | null,
	tenantId: string,
): boolean {
	return decodeUnverifiedJwtClaims(session)?.dct === tenantId;
}

/**
 * The signed-in subject to attach to a client error report, decoded from the
 * host-only product session WITHOUT verification.
 *
 * This is a triage label and never authority: the report it rides on grants
 * nothing, and every real decision in this Worker is made elsewhere from a
 * verified session. Deriving it here rather than accepting it in the body is
 * what keeps the endpoint from being an identity-spoofing surface.
 */
function reportedUserIdFromSession(request: Request): string | undefined {
	const session = resolveProductSession(
		request.headers.get("Cookie"),
		OS_BROKER_SESSION_COOKIE,
	);
	if (!session) return undefined;
	const subject = decodeUnverifiedJwtClaims(session)?.sub;
	return typeof subject === "string" && subject.length > 0
		? subject
		: undefined;
}

/**
 * One ingest per isolate: it owns the log-shed window, so it must outlive a
 * single request without being rebuilt per call.
 */
const clientErrorIngest = createOsClientErrorIngest();

/** Same per-isolate lifetime as the error sink: it owns its own log-shed window. */
const webMcpTelemetryIngest = createWebMcpTelemetryIngest();

function withCollabSession(
	request: Request,
	env: OsRouterEnv,
	hostTenantId: string | null,
): Request | null {
	const broker = withBrokerApiSession(
		request,
		OS_BROKER_SESSION_COOKIE,
		false,
		hostTenantId,
	);
	if (broker) {
		const session = resolveProductSession(
			request.headers.get("Cookie"),
			OS_BROKER_SESSION_COOKIE,
		);
		if (!session) return null;
		const headers = new Headers(broker.headers);
		headers.set(COLLAB_VERIFIED_SESSION_HEADER, session);
		return new Request(broker, { headers });
	}
	// Direct agent clients cannot attach cookies to a WebSocket handshake, but
	// can present a signed Descope bearer. It receives the same API authorization
	// and tenant-bound presence verification as the browser lane.
	if (request.headers.get("Authorization")?.startsWith("Bearer "))
		return request;
	if (request.headers.get("X-API-Key")?.startsWith("sk_")) return request;
	// Zero-account local development has no identity provider by design.
	return env.DESCOPE_PROJECT_ID ? null : request;
}

function isLocalDemoOrigin(request: Request, env: OsRouterEnv): boolean {
	return (
		env.TEDIX_LOCAL_DEMO_ENABLED === "true" &&
		isLocalDemoProject(env.DESCOPE_PROJECT_ID) &&
		isLoopbackUrl(request.url)
	);
}

function withLocalDemoAuthorization(
	request: Request,
	env: OsRouterEnv,
): Request | null {
	if (!isLocalDemoOrigin(request, env)) return null;
	const headers = new Headers(request.headers);
	headers.set("Authorization", `Bearer ${LOCAL_DEMO_TOKEN}`);
	return new Request(request, { headers });
}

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

/**
 * Same-origin API proxy: `/api/*` on a tenant host forwards to `apps/api`
 * over the service binding, so the browser talks one origin (cookies flow,
 * no CORS, EventSource works) while `apps/api` remains the sole authority —
 * the proxy forwards the caller's own credentials (Authorization, Cookie,
 * Last-Event-ID) untouched and apps/api re-derives the organization from
 * them. The hostname selects the requested organization context but grants no
 * authority; apps/api independently verifies membership and permissions.
 *
 * Two deliberate subtractions:
 * - a client-supplied `X-Tedix-Tenant-Id` is stripped, then replaced with the
 *   provisioned hostname's resolved tenant id.
 * - Responses pass through as-is (status, headers, streaming body) so SSE
 *   frames flow unbuffered; the document security headers are for the shell,
 *   not API payloads.
 */
async function proxyApiRequest(
	request: Request,
	env: OsRouterEnv,
	url: URL,
	hostTenantId: string | null = null,
): Promise<Response> {
	if (!env.API_SERVICE) {
		return refuse(503, "The local runner has no API binding.");
	}
	const upstream = new URL(
		url.pathname.replace(/^\/(?:cli\/)?api/, "") || "/",
		"https://api",
	);
	upstream.search = url.search;
	// Dictation submits the short-lived, API-validated kernel token minted by
	// `/kernel/ws-token`. Preserve it across the public-ingress header scrub for
	// this one route; all other browser API traffic continues to use the
	// httpOnly session translation below.
	const voiceTranscriptionAuthorization = isKernelVoiceTranscriptionPath(
		url.pathname,
	)
		? request.headers.get("Authorization")
		: null;
	const headers = new Headers(request.headers);
	// Every request reaching this proxy is public browser ingress: strip EVERY
	// client-suppliable internal-trust marker (service-binding flag, caller
	// identity/authority, tenancy, external-agent identity, operator consent…)
	// before forwarding to the trusted apps/api binding. A browser never
	// legitimately supplies one, and leaving them verbatim is one Host/IP
	// refactor away from a cross-tenant authority grant. `false` = always
	// external here; this origin never receives an internally-stamped request.
	applyInboundTrustHeaderHygiene(headers, false);
	if (voiceTranscriptionAuthorization)
		headers.set("Authorization", voiceTranscriptionAuthorization);
	// The scoped WebSocket-token mint deliberately accepts a Descope bearer,
	// not cookies. The OS session is httpOnly, so translate it only inside this
	// trusted same-origin proxy for this exact endpoint; the browser never sees
	// the long-lived session JWT and receives only the 10-minute kernel token.
	// authz: public — same-origin proxy ingress; apps/api validates the translated bearer and tenant membership.
	if (url.pathname === "/api/kernel/ws-token") {
		const session = resolveProductSession(
			headers.get("Cookie"),
			DESCOPE_SESSION_COOKIE,
		);
		if (!session)
			return refuseApi(url, 401, "UNAUTHORIZED", "Authentication required.");
		headers.set("Authorization", `Bearer ${session}`);
		headers.delete("Cookie");
	}
	// The hostname decides the organization context: the client override was
	// stripped above, and the WORKER asserts the host org's tenant id. apps/api
	// independently proves the caller's membership in the asserted tenant
	// (resolveTenantOverride) and fails closed on a mismatch, so a session whose
	// selected Descope tenant differs from the host can never read or write
	// another org through this origin.
	if (hostTenantId) headers.set("X-Tedix-Tenant-Id", hostTenantId);
	const hasBody = request.method !== "GET" && request.method !== "HEAD";
	// A service binding may consume a forwarded ReadableStream after this
	// proxy handler has returned. Workerd then rejects multipart dictation with
	// "Can't read from request stream after response has been sent." Buffer only
	// the explicitly size-bounded voice upload; keep all other API bodies and
	// SSE responses streaming.
	const body = hasBody
		? isKernelVoiceTranscriptionPath(url.pathname)
			? await request.arrayBuffer()
			: request.body
		: null;
	return env.API_SERVICE.fetch(
		new Request(upstream.toString(), {
			method: request.method,
			headers,
			body,
			redirect: "manual",
			// Required by Node's fetch for streamed bodies; accepted by workerd.
			duplex: "half",
		} as RequestInit),
	);
}

/**
 * An unprovisioned slug must not resolve — `docs/engineering/product/tedix-os.md` makes
 * that a product rule, and serving the shell to one would leak the existence
 * and shape of the surface. `os.tedix.dev` is the central launcher: it serves
 * the SPA (the CLI-login org picker and workspace launcher) and resolves no
 * tenant, so it skips tenant provisioning and falls through to asset serving.
 */
export async function handleOsRequest(
	request: Request,
	env: OsRouterEnv,
	resolver: TenantResolver = resolveTenantViaApi,
): Promise<Response> {
	const startedAt = performance.now();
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
				| import("@tedix/api-contract/schemas/organization").PersonalAgentDiscovery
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

	if (
		url.pathname === "/api" ||
		url.pathname.startsWith("/api/") ||
		url.pathname === "/cli/api" ||
		url.pathname.startsWith("/cli/api/")
	) {
		const cliApi =
			url.pathname === "/cli/api" || url.pathname.startsWith("/cli/api/");
		// A share-link guest has no account: these exact open, redemption and
		// app calls carry their own capability in the body, so they pass without
		// a session. A client-chosen Authorization header never reaches apps/api.
		// The open, redeem and session calls keep this host's own session (its
		// product session minted for this tenant, or an OIDC organization's
		// session), so an organization or invited link can tell who is opening
		// it; the app calls carry no browser credential at all.
		// authz: public — apps/api binds every call to one share link; a forwarded session only identifies the recipient.
		const shareFileRead =
			(request.method === "GET" || request.method === "HEAD") &&
			GUEST_SHARE_FILE_PATH.test(url.pathname);
		if (
			!cliApi &&
			((request.method === "POST" && GUEST_SHARE_API_PATH.test(url.pathname)) ||
				shareFileRead)
		) {
			const headers = new Headers(request.headers);
			headers.delete("Cookie");
			headers.delete("Authorization");
			const recipientSession =
				hostTenantId &&
				(RECIPIENT_SHARE_API_PATH.test(url.pathname) || shareFileRead)
					? hostRecipientSessionCookie(
							request.headers.get("Cookie"),
							hostTenantId,
							oidcOrganization,
						)
					: null;
			if (recipientSession) headers.set("Cookie", recipientSession);
			return proxyApiRequest(
				new Request(request, { headers }),
				env,
				url,
				hostTenantId,
			);
		}
		// Signed workspace-file part uploads carry their own HMAC capability
		// and deliberately send no session cookie, so — like the share-link
		// calls above — they pass without a product session. Ambient
		// credentials are stripped; apps/api verifies exp + sig itself.
		// authz: public — apps/api verifies the signed part capability; a forwarded session adds nothing.
		if (
			!cliApi &&
			request.method === "PUT" &&
			WORKSPACE_FILE_UPLOAD_API_PATH.test(url.pathname)
		) {
			const headers = new Headers(request.headers);
			headers.delete("Cookie");
			headers.delete("Authorization");
			return proxyApiRequest(
				new Request(request, { headers }),
				env,
				url,
				hostTenantId,
			);
		}
		// The blueprint landing page's read: a published gallery summary with no
		// tenant data, so it passes without a session and without any browser
		// credential. apps/api rate-limits it per client IP.
		// authz: public — apps/api serves only the strict public blueprint summary.
		if (
			!cliApi &&
			request.method === "GET" &&
			PUBLIC_BLUEPRINT_API_PATH.test(url.pathname)
		) {
			const headers = new Headers(request.headers);
			headers.delete("Cookie");
			headers.delete("Authorization");
			return proxyApiRequest(
				new Request(request, { headers }),
				env,
				url,
				hostTenantId,
			);
		}
		if (cliApi && tenant.kind !== "launcher") {
			return refuseApi(
				url,
				404,
				"NOT_FOUND",
				"CLI APIs are only served on the launcher host.",
			);
		}
		const descopeSessionBootstrap =
			tenant.kind === "launcher" &&
			(url.pathname ===
				`${cliApi ? "/cli/api" : "/api"}/rpc/organizations/getMyOrganization` ||
				(!cliApi && DESCOPE_SESSION_LAUNCHER_API_PATHS.has(url.pathname)));
		const { hasOidcSession } = await import("./auth/oidc");
		let authenticated =
			(!cliApi && hasOidcSession(request) ? request : null) ??
			withLocalDemoAuthorization(request, env) ??
			withBrokerApiSession(
				request,
				cliApi ? CLI_BROKER_SESSION_COOKIE : OS_BROKER_SESSION_COOKIE,
				// These exact canonical bootstrap verbs run after Descope authentication
				// but before a product-specific broker session exists. The invitation
				// handler independently binds the D1 row to the verified bearer subject.
				// Every other apex API requires its product-specific cookie.
				descopeSessionBootstrap,
				cliApi ? null : hostTenantId,
			);
		if (!authenticated) {
			return refuseApi(url, 401, "UNAUTHORIZED", "Authentication required.");
		}
		if (isKernelVoiceTranscriptionPath(url.pathname)) {
			const authorization = request.headers.get("Authorization");
			if (authorization) {
				const headers = new Headers(authenticated.headers);
				headers.set("Authorization", authorization);
				authenticated = new Request(authenticated, { headers });
			}
		}
		const proxyStartedAt = performance.now();
		const response = await proxyApiRequest(
			authenticated,
			env,
			url,
			hostTenantId,
		);
		if (!/^\/(?:cli\/)?api\/rpc\//.test(url.pathname)) return response;
		const finishedAt = performance.now();
		const headers = new Headers(response.headers);
		// Durations stop at upstream response headers; never consume the body.
		// os-api contains the API's own timings, and os-total contains all phases.
		headers.append(
			"Server-Timing",
			[
				`os-tenant;dur=${Math.round((tenantResolvedAt - startedAt) * 10) / 10}`,
				`os-session;dur=${Math.round((proxyStartedAt - tenantResolvedAt) * 10) / 10}`,
				`os-api;dur=${Math.round((finishedAt - proxyStartedAt) * 10) / 10}`,
				`os-total;dur=${Math.round((finishedAt - startedAt) * 10) / 10}`,
			].join(", "),
		);
		return new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers,
		});
	}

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
	if (tenant.kind === "tenant") {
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

	const isSandboxProxy =
		url.pathname === "/sandbox_proxy" || url.pathname === "/sandbox_proxy.html";
	// A tenant document needs this host's product session or the verified,
	// agent path above. The API and gateway authorize each data call.
	if (
		tenant.kind === "tenant" &&
		hostTenantId &&
		isDocumentNavigation(request) &&
		!agentDocument &&
		// This static relay holds no tenant data. Guest apps need it before any
		// account session; their data calls still require the share capability.
		!isSandboxProxy &&
		// The guest document holds no tenant data. Its calls carry the share session.
		url.pathname !== GUEST_DOCUMENT_PATH &&
		// The default browser must read and clear Desktop's fragment before
		// the broker navigates away. This document reads no tenant data.
		url.pathname !== "/oauth/desktop" &&
		// The desktop app finishes a browser sign-in by loading `/login` with a
		// one-time token after "#", which never reaches this server. Sending
		// that load to the sign-in bounce drops the token and leaves the person
		// on the sign-in form. The page holds no organization data; without a
		// token it goes to "/" and so back through this gate.
		!(
			url.pathname === "/login" &&
			request.headers.get("User-Agent")?.includes("TedixDesktop/")
		) &&
		// A permanent share address likewise mounts signed-out; its open call
		// answers whether the link needs sign-in on this host. The page asks for
		// that sign-in with `?sign-in`, which takes the ordinary gate below and
		// returns to the same address.
		!(
			SHARE_DOCUMENT_PATH.test(url.pathname) &&
			!url.searchParams.has(SHARE_SIGN_IN_PARAM)
		) &&
		// A shared blueprint page holds no tenant data; its install action is
		// what asks the visitor to sign in.
		!BLUEPRINT_DOCUMENT_PATH.test(url.pathname) &&
		// The share preview picture is one fixed image with no tenant data;
		// link-preview crawlers fetch it without an account.
		url.pathname !== SHARE_PREVIEW_IMAGE_PATH &&
		!(await (
			await import("./auth/oidc")
		).oidcSessionMatchesTenant(request, env.API_SERVICE, hostTenantId)) &&
		!productSessionMatchesTenant(
			resolveProductSession(
				request.headers.get("cookie"),
				OS_BROKER_SESSION_COOKIE,
			),
			hostTenantId,
		)
	) {
		if (oidcOrganization)
			return withSecurityHeaders(
				Response.redirect(
					new URL(
						`/auth/oidc/start?organization=${encodeURIComponent(hostTenantId)}`,
						url.origin,
					),
					302,
				),
			);
		// A failed broker callback deliberately returns to the fixed product
		// recovery document with an error. Let that one document mount the login
		// UI; redirecting it immediately would create an unbounded recovery loop.
		// Redirect to the same-origin bounce document rather than to `start`
		// directly: a 302 preserves the navigation's original provenance, and a
		// visitor following a link from Slack or email would otherwise reach the
		// same-origin-gated start verb cross-site and see a bare 403.
		if (!url.searchParams.has("error")) {
			const bounce = new URL("/auth/session-broker/continue", url.origin);
			bounce.searchParams.set("redirect_to", `${url.pathname}${url.search}`);
			return withSecurityHeaders(Response.redirect(bounce, 302));
		}
	}

	let assetRequest = request;
	if (agentDocument) {
		const headers = new Headers(request.headers);
		headers.delete("Authorization");
		headers.delete("Cookie");
		assetRequest = new Request(request, { headers });
	}
	const asset = await env.ASSETS.fetch(assetRequest);
	// authz: public Static install metadata contains no tenant data; ordinary host gates above still apply.
	if (
		url.pathname === "/manifest.webmanifest" &&
		asset.ok &&
		asset.headers.get("Content-Type")?.split(";")[0] !== "text/html"
	) {
		const manifest = new Response(asset.body, asset);
		manifest.headers.set("Content-Type", "application/manifest+json");
		return withSecurityHeaders(manifest);
	}
	// The shell document gets the shared WebMCP bridge tag appended into <head>
	// on tenant hosts — after header stamping, which
	// HTMLRewriter's transform preserves. The sandbox proxy is exempt: widget
	// guests run on a null origin, where the injected module script dies on
	// CORS and has no business running anyway.
	const stamped = withSecurityHeaders(
		asset,
		isSandboxProxy ? "SAMEORIGIN" : "DENY",
	);
	if (agentDocumentExecutionId)
		stamped.headers.set(
			"X-Tedix-Gateway-Execution-Id",
			agentDocumentExecutionId,
		);
	// Build hashes change with the bytes. Cache only static code in this browser;
	// shell documents, API responses, missing assets and cookies stay no-store.
	const assetType = stamped.headers.get("Content-Type")?.split(";")[0]?.trim();
	if (
		(request.method === "GET" || request.method === "HEAD") &&
		stamped.status === 200 &&
		!stamped.headers.has("Set-Cookie") &&
		!url.search &&
		/^\/assets\/[^/]+-[A-Za-z0-9_-]{8,}\.(js|css)$/.test(url.pathname) &&
		(assetType === "text/javascript" ||
			assetType === "application/javascript" ||
			assetType === "text/css")
	) {
		stamped.headers.set(
			"Cache-Control",
			"private, max-age=31536000, immutable",
		);
	}
	if (isSandboxProxy) return stamped;
	// A share address carries its link preview in the document itself, so a
	// chat app or social site can show it without running the page.
	const shareId = SHARE_DOCUMENT_PATH.exec(url.pathname)?.[1];
	const page =
		shareId &&
		tenant.kind === "tenant" &&
		hostTenantId &&
		request.method === "GET" &&
		stamped.status === 200 &&
		!url.searchParams.has(SHARE_SIGN_IN_PARAM)
			? injectSharePreview(
					stamped,
					await fetchSharePreview(env.API_SERVICE, shareId, hostTenantId),
					url,
				)
			: stamped;
	return injectWebMcpBridge(
		page,
		tenant.kind,
		customResolution?.slug ?? undefined,
	);
}

/** The mock workspace object `apps/os/dev/mock-workspace-object.ts` listens here. */
const LOCAL_WORKSPACE_OBJECT_URL = "http://localhost:8793";
/** Scope and identity the OS Worker asserts to the workspace object after authorizing the caller. */
const WORKSPACE_ORG_HEADER = "X-Workspace-Org";
const WORKSPACE_ID_HEADER = "X-Workspace-Id";
const WORKSPACE_CHAT_PERSON_HEADER = "X-Tedix-Person";
const WORKSPACE_ACTOR_HEADER = "X-Workspace-Actor-Id";
const WORKSPACE_CHAT_ROLE_HEADER = "X-Tedix-Workspace-Role";

/**
 * Workspace chat socket: `/workspace/{workspaceId}/chat` upgrades straight into
 * the workspace object, which runs the agent loop and streams its ledger.
 *
 * Authorization happens HERE, per connection, exactly as for `/collab`: the
 * caller's own credentials must pass the workspace presence read through
 * apps/api before the socket reaches the object. The object then trusts the
 * identity headers this Worker sets; a browser can never reach the binding.
 */
async function handleWorkspaceChatUpgrade(
	request: Request,
	env: OsRouterEnv,
	workspaceId: string,
	tenant: ReturnType<typeof resolveOsTenant>,
	hostTenantId: string | null,
	organizationId: string | null,
	after: string | null,
	resolver: TenantResolver,
	tenantMs: number,
	/** An organization admin's read-only inspection; the API decides whether it holds. */
	inspect = false,
): Promise<Response> {
	const localDemo = isLocalDemoOrigin(request, env);
	if (tenant.kind !== "tenant" && !localDemo) {
		return refuse(404, "Workspace chat is only served on tenant hosts.");
	}
	if (!/^[0-9a-f-]{36}$/i.test(workspaceId) && !localDemo) {
		return refuse(404, "Malformed workspace chat path.");
	}
	const upstream = env.WORKSPACE_RUNTIME
		? {
				fetch: serviceBindingFetch(env.WORKSPACE_RUNTIME),
				base: "https://workspace.internal",
			}
		: localDemo
			? {
					fetch: globalThis.fetch.bind(globalThis),
					base: LOCAL_WORKSPACE_OBJECT_URL,
				}
			: null;
	const available = upstream !== null && Boolean(env.API_SERVICE);
	// A plain GET is the browser's probe: a socket that fails before it opens
	// cannot tell "the object is away" from "this origin has no object lane",
	// and the pane says something different for each.
	const url = new URL(request.url);
	const search = url.searchParams.get("search");
	const changeChat = request.method === "POST";
	if (changeChat) {
		if (inspect || request.headers.get("Origin") !== url.origin)
			return refuse(403, "Conversation actions must come from this site.");
		if (
			request.headers.get("Content-Type")?.split(";")[0] !== "application/json"
		)
			return refuse(415, "Expected a JSON conversation action.");
	} else if (request.method !== "GET") {
		return refuse(405, "Expected GET or POST.");
	}
	if (
		!changeChat &&
		search === null &&
		request.headers.get("Upgrade")?.toLowerCase() !== "websocket"
	) {
		return withSecurityHeaders(
			new Response(JSON.stringify({ available }), {
				status: 200,
				headers: {
					"Content-Type": "application/json; charset=utf-8",
					"Cache-Control": "no-store",
				},
			}),
		);
	}
	if (!upstream || !env.API_SERVICE) {
		return refuse(503, "Workspace chat is unavailable on this origin.");
	}
	if (!organizationId && localDemo) {
		if (tenant.kind === "local" && tenant.slug) {
			const resolution = await resolveWithCache(env, tenant.slug, resolver);
			if (resolution === "unavailable")
				return tenantResolutionUnavailable(request);
			organizationId = resolution.organizationId ?? null;
		} else {
			organizationId = LOCAL_DEMO_ORGANIZATION_ID;
		}
	}
	if (!organizationId) {
		return refuse(503, "Organization is unavailable.");
	}
	const apiHeaders: Record<string, string> = {};
	const authorization = request.headers.get("Authorization");
	const cookie = request.headers.get("Cookie");
	if (authorization) apiHeaders.Authorization = authorization;
	if (cookie) apiHeaders.Cookie = cookie;
	if (hostTenantId) apiHeaders["X-Tedix-Tenant-Id"] = hostTenantId;
	if (inspect) apiHeaders[OS_WORKSPACE_INSPECTION_HEADER] = workspaceId;
	let presence: WorkspacePresenceIdentity;
	const presenceStartedAt = performance.now();
	try {
		presence = await callRpc<WorkspacePresenceIdentity>(
			"osCollaborators/presence",
			{ workspaceId },
			{
				apiUrl: "https://api",
				fetch: serviceBindingFetch(env.API_SERVICE),
				headers: apiHeaders,
				timeoutMs: 5_000,
			},
		);
	} catch (error) {
		if (!localDemo) {
			if (
				error instanceof RpcCallError &&
				[401, 403, 404].includes(error.status)
			)
				return refuse(403, "You do not have access to this workspace.");
			return refuse(
				503,
				"Tedix is busy. Workspace chat will try to reconnect.",
			);
		}
		presence = { workspaceId, displayName: "Local owner", role: "owner" };
	}
	if (presence.workspaceId !== workspaceId)
		return refuse(403, "You do not have access to this workspace.");
	if (presence.role === "use" || (changeChat && presence.role === "inspect")) {
		return refuse(403, "Workspace chat requires build access.");
	}
	const headers = new Headers();
	for (const name of [
		"Upgrade",
		"Connection",
		"Sec-WebSocket-Key",
		"Sec-WebSocket-Version",
		"Sec-WebSocket-Protocol",
		"Sec-WebSocket-Extensions",
	]) {
		const value = request.headers.get(name);
		if (value) headers.set(name, value);
	}
	headers.set(WORKSPACE_CHAT_PERSON_HEADER, presence.displayName);
	headers.set(WORKSPACE_CHAT_ROLE_HEADER, presence.role);
	headers.set(WORKSPACE_ID_HEADER, workspaceId);
	// The object writes turns under this actor; it never sees a credential.
	if (presence.userId) headers.set(WORKSPACE_ACTOR_HEADER, presence.userId);
	if (organizationId) headers.set(WORKSPACE_ORG_HEADER, organizationId);
	if (changeChat) {
		const body = await readTextCapped(request, 4096);
		if (body === null) return refuse(413, "Conversation action is too large.");
		headers.set("Content-Type", "application/json");
		return withSecurityHeaders(
			await upstream.fetch(
				`${upstream.base}/workspaces/${encodeURIComponent(workspaceId)}/chat-actions`,
				{ headers, method: "POST", body },
			),
		);
	}
	if (search !== null) {
		if (!search.trim() || search.length > 200)
			return refuse(400, "Search for up to 200 characters.");
		return upstream.fetch(
			`${upstream.base}/workspaces/${encodeURIComponent(workspaceId)}/search?search=${encodeURIComponent(search)}`,
			{ headers, method: "GET" },
		);
	}
	// The object replays every event after this cursor, then streams live.
	const query = after && /^\d+$/.test(after) ? `?after=${after}` : "";
	const upstreamStartedAt = performance.now();
	const response = await upstream.fetch(
		`${upstream.base}/workspaces/${encodeURIComponent(workspaceId)}/subscribe${query}`,
		{ headers, method: "GET" },
	);
	console.info({
		event: "workspace_chat_upgrade_timing",
		status: response.status,
		tenantMs: Math.round(tenantMs),
		presenceMs: Math.round(upstreamStartedAt - presenceStartedAt),
		upstreamMs: Math.round(performance.now() - upstreamStartedAt),
	});
	return response;
}

/**
 * Collaborative-editing socket: `/collab/{workspaceId}/{docKey}` on a tenant
 * host upgrades into the workspace's CollabRoom Durable Object.
 *
 * The room holds LIVE SESSION STATE ONLY (an OT change stream plus presence) —
 * canonical truth stays in D1 behind apps/api's CAS revision contracts, and the
 * DO never sees a credential. Authorization happens HERE, per connection: the
 * caller's own forwarded credentials must read the document through apps/api
 * (the sole authority) before the socket reaches the room. The hostname slug
 * only namespaces the room id; it grants nothing.
 *
 * Workspace rooms use a document read as the authorization probe and accept
 * the client's initial seed. Work candidates use `/collab/work/{workId}/{docKey}`:
 * the API's bounded candidate read supplies the exact server-reserved descriptor,
 * while only the admitted executor can hydrate its immutable source base. Browser
 * seeds and canonical changes never replace a Work candidate's server-owned base.
 */
async function handleCollabUpgrade(
	request: Request,
	env: OsRouterEnv,
	url: URL,
	tenant: ReturnType<typeof resolveOsTenant>,
	hostTenantId: string | null = null,
): Promise<Response> {
	const localDemo = isLocalDemoOrigin(request, env);
	if (tenant.kind !== "tenant" && !localDemo) {
		return refuse(404, "Collaboration is only served on tenant hosts.");
	}
	if (!env.COLLAB_ROOM || !env.API_SERVICE) {
		return refuse(503, "Collaboration is unavailable on this origin.");
	}
	if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
		return refuse(426, "Expected a WebSocket upgrade.");
	}
	const segments = url.pathname.split("/").filter(Boolean);
	const workScoped = segments[1] === "work";
	const workItemId = workScoped ? segments[2] : undefined;
	const workspaceId = workScoped ? "" : (segments[1] ?? "");
	const rawDocKey = segments[workScoped ? 3 : 2];
	const docKey = rawDocKey ? decodeURIComponent(rawDocKey) : "";
	if (
		(workScoped
			? !workItemId || segments.length !== 4
			: !workspaceId || segments.length !== 3) ||
		!docKey
	) {
		return refuse(404, "Malformed collaboration room path.");
	}
	// The caller's OWN credentials authenticate this read — never a
	// service-binding claim, which would swap the auth mode and evaluate
	// the call without the user's org context (the /api proxy sets no such
	// header either). Reading the selected document proves its exact
	// workspace membership. The workspace-wide room instead keeps only the
	// collaborator endpoint's allowlisted name and effective role.
	const apiHeaders: Record<string, string> = {};
	const authorization = request.headers.get("Authorization");
	const apiKey = request.headers.get("X-API-Key");
	const cookie = request.headers.get("Cookie");
	if (authorization) apiHeaders.Authorization = authorization;
	if (apiKey) apiHeaders["X-API-Key"] = apiKey;
	if (cookie) apiHeaders.Cookie = cookie;
	if (hostTenantId) apiHeaders["X-Tedix-Tenant-Id"] = hostTenantId;
	const rpcOptions = {
		apiUrl: "https://api",
		fetch: serviceBindingFetch(env.API_SERVICE),
		headers: apiHeaders,
		timeoutMs: 5_000,
	};
	let workspacePresence: WorkspacePresenceIdentity | null = null;
	let repositoryCandidate: RepositoryCandidateDescriptor | undefined;
	let appDraft:
		| { gadgetId: string; proposalId: string; baseRevisionId: string }
		| undefined;
	try {
		const separator = docKey.indexOf(":");
		const kind = separator > 0 ? docKey.slice(0, separator) : "";
		const documentId = separator > 0 ? docKey.slice(separator + 1) : "";
		if (!documentId) throw new Error("Malformed collaboration document key");
		// `app:<gadgetId>` is a runtime app's own room (who is using it, and its
		// live updates); it is admitted by the same read as the app's manifest.
		if (workScoped) {
			const [candidateWorkId, attemptId] = documentId.split(":");
			if (
				localDemo ||
				kind !== "repo-candidate" ||
				candidateWorkId !== workItemId ||
				!attemptId
			)
				throw new Error("Malformed Work candidate key");
			const result = await callRpc<{
				descriptor: unknown;
				state: { sealed: boolean };
			}>(
				"workItems/readRepositoryCandidate",
				{ id: workItemId, attemptId },
				rpcOptions,
			);
			const organization = await callRpc<{ organization: { id: string } }>(
				"userSettings/getContext",
				{},
				rpcOptions,
			);
			const descriptor = RepositoryCandidateDescriptorSchema.parse(
				result.descriptor,
			);
			if (
				result.state.sealed ||
				descriptor.workItemId !== workItemId ||
				descriptor.organizationId !== organization.organization.id ||
				descriptor.docKey !== docKey ||
				descriptor.docKey !== repositoryCandidateDocKey(descriptor) ||
				descriptor.roomName !== repositoryCandidateRoomName(descriptor)
			)
				throw new Error("Repository candidate scope changed");
			repositoryCandidate = descriptor;
		} else if (kind === "workspace" && documentId === workspaceId) {
			workspacePresence = await callRpc<WorkspacePresenceIdentity>(
				"osCollaborators/presence",
				{ workspaceId },
				rpcOptions,
			);
			if (workspacePresence.workspaceId !== workspaceId) {
				throw new Error("Workspace presence mismatch");
			}
		} else if (kind === "app-draft") {
			const [gadgetId, proposalId, baseRevisionId, extra] =
				documentId.split(":");
			if (!gadgetId || !proposalId || !baseRevisionId || extra !== undefined)
				throw new Error("Malformed app draft key");
			const draft = await callRpc<{ role: string; revisionId: string }>(
				"osAppRuntime/draft",
				{ workspaceId, gadgetId, proposalId },
				rpcOptions,
			);
			if (draft.role !== "build" || draft.revisionId !== baseRevisionId)
				throw new Error("App draft base or access changed");
			appDraft = { gadgetId, proposalId, baseRevisionId };
		} else if (kind === "gadget" || kind === "app") {
			const detail = await callRpc<CollabGadgetDetail>(
				"osWorkspaces/gadgets/get",
				{ workspaceId, gadgetId: documentId },
				rpcOptions,
			);
			if (detail.gadget.workspaceId !== workspaceId) {
				throw new Error("App workspace mismatch");
			}
		} else if (kind === "output") {
			const detail = await callRpc<CollabOutputDetail>(
				"osWorkspaces/outputs/get",
				{ outputId: documentId },
				rpcOptions,
			);
			if (detail.output.workspaceId !== workspaceId) {
				throw new Error("Output workspace mismatch");
			}
		} else {
			throw new Error("Unsupported collaboration document kind");
		}
	} catch {
		// Unauthorized, foreign-org, and not-found all collapse to one refusal:
		// room existence must not leak across organizations.
		console.warn("Collab upgrade refused: document authorization failed");
		return refuse(403, "You do not have access to this workspace.");
	}
	let collabUserId: string | null = null;
	const authenticatedPresence = localDemo
		? await localCollabPresence("local")
		: env.DESCOPE_PROJECT_ID
			? hostTenantId
				? await authenticateCollabPresence(
						request,
						env.DESCOPE_PROJECT_ID,
						hostTenantId,
						undefined,
						request.headers.get(COLLAB_VERIFIED_SESSION_HEADER) ?? undefined,
						workspacePresence
							? undefined
							: async (subject) => {
									const context = await callRpc<{
										organization: { id: string };
									}>("userSettings/getContext", {}, rpcOptions);
									const members = await callRpc<{
										data: { descopeUserId: string; name: string | null }[];
									}>(
										"members/listMembers",
										{
											organizationId: context.organization.id,
											limit: 100,
											offset: 0,
										},
										rpcOptions,
									);
									return (
										members.data.find(
											(member) => member.descopeUserId === subject,
										)?.name ?? null
									);
								},
						workspacePresence !== null ||
							appDraft !== undefined ||
							repositoryCandidate !== undefined,
						(subject) => {
							collabUserId = subject;
						},
					)
				: null
			: await localCollabPresence(
					tenant.kind === "tenant" ? tenant.slug : "local",
				);
	const presence =
		authenticatedPresence && workspacePresence
			? {
					...authenticatedPresence,
					// The workspace's own answer, unless it only has a placeholder
					// and the sign-in carries the person's name.
					displayName: isPlaceholderPresenceName(workspacePresence.displayName)
						? authenticatedPresence.displayName
						: workspacePresence.displayName,
					role: workspacePresence.role,
				}
			: authenticatedPresence;
	if (
		!presence ||
		(repositoryCandidate && !collabUserId) ||
		(appDraft && !localDemo && !collabUserId)
	) {
		// Do not surface the distinction to the caller: it would reveal whether a
		// document exists. The server log retains the operational cause without
		// recording a credential, document id, or identity payload.
		console.warn("Collab upgrade refused: presence verification failed");
		return refuse(403, "Collaboration identity is unavailable.");
	}
	const tenantScope = tenant.kind === "tenant" ? tenant.slug : "local";
	const roomName = repositoryCandidate
		? repositoryCandidate.roomName
		: appDraft
			? appDraftRoomName({ tenantSlug: tenantScope, workspaceId, ...appDraft })
			: `${tenantScope}:${workspaceId}:${docKey}`;
	const room = durableObjectStubByName(env.COLLAB_ROOM, env, roomName);
	// Credentials stop at this Worker. The DO receives only a strict, verified,
	// privacy-safe presence projection over the internal namespace binding.
	const headers = new Headers(request.headers);
	headers.delete("Authorization");
	headers.delete("Cookie");
	headers.delete("X-API-Key");
	headers.delete(COLLAB_VERIFIED_SESSION_HEADER);
	// Strip every client-suppliable internal-trust marker (this is public
	// browser ingress) so no forged identity/authority header reaches the room.
	applyInboundTrustHeaderHygiene(headers, false);
	headers.delete(COLLAB_PRESENCE_HEADER);
	headers.set(COLLAB_PRESENCE_HEADER, JSON.stringify(presence));
	headers.delete("X-Tedix-Collab-Access");
	headers.delete("X-Tedix-Repository-Candidate-Access");
	if (repositoryCandidate && collabUserId) {
		headers.set(
			"X-Tedix-Repository-Candidate-Access",
			JSON.stringify({ descriptor: repositoryCandidate, userId: collabUserId }),
		);
	} else if (collabUserId) {
		headers.set(
			"X-Tedix-Collab-Access",
			JSON.stringify({
				workspaceId,
				userId: collabUserId,
				...(appDraft ? { appDraft } : {}),
				role: workspacePresence?.role === "use" ? "use" : "build",
			}),
		);
	}
	return room.fetch(new Request(request, { headers }));
}

// The runtime invokes fetch(request, env, executionContext); the wrapper keeps
// the third argument from shadowing handleOsRequest's injectable resolver.
export default {
	fetch: (request: Request, env: OsRouterEnv) => handleOsRequest(request, env),
};

// Durable Object class for the COLLAB_ROOM binding.
export { CollabRoom } from "./collab/room";
