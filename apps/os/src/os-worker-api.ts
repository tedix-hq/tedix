import { DESCOPE_SESSION_COOKIE } from "@tedix/auth/web";
import { LOCAL_DEMO_TENANT_ID, LOCAL_DEMO_TOKEN } from "@tedix/auth/local-demo";
import { WORKSPACE_FILE_PART_BYTES } from "@tedix/api-contract/schemas/workspace-files";
import { resolveProductSession } from "@tedix/auth/product-session-cookies";
import type { OsTenantRoute } from "@/shared/os-tenant";
import { applyInboundTrustHeaderHygiene } from "@tedix/worker-kit/request-auth";
import {
	CLI_BROKER_SESSION_COOKIE,
	OS_BROKER_SESSION_COOKIE,
} from "./auth/session-broker";
import { isOrpcTransportPath, refuse, refuseApi } from "./os-worker-responses";
import {
	withBrokerApiSession,
	hostRecipientSessionCookie,
	isLocalDemoOrigin,
	withLocalDemoAuthorization,
} from "./os-worker-sessions";
import type { OsRouterEnv } from "./worker";

const GUEST_SHARE_API_PATH =
	/^\/api\/os-shared\/(?:open|redeem|session|output|file|chat\/(?:open|read|send)|email\/(?:request|verify)|app\/(?:open|call|read|save|changes|revision|image)|review\/(?:read|comment)|client\/(?:responses|respond))$/;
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
/** Above the largest oRPC input (base64 Drive export of an 8 MB Output). */
const RPC_REQUEST_BODY_MAX_BYTES = 32 * 1024 * 1024;
/**
 * The share calls that may carry the visitor's own host session: an
 * `organization` or `invited` link needs to know who is opening it. The app
 * calls never do; their share session is the only credential.
 */
const RECIPIENT_SHARE_API_PATH =
	/^\/api\/os-shared\/(?:open|redeem|session|output|file)$/;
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
function isKernelVoiceTranscriptionPath(pathname: string): boolean {
	return pathname === "/api/kernel/voice/transcribe";
}

/** Reads at most `limit` bytes; `null` (stream cancelled) when the body is larger. */
async function readBoundedBody(
	request: Request,
	limit: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
	const declared = Number(request.headers.get("Content-Length"));
	if (!request.body) return new Uint8Array();
	if (declared > limit) {
		await request.body.cancel().catch(() => {});
		return null;
	}
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > limit) {
			await reader.cancel().catch(() => {});
			return null;
		}
		chunks.push(value);
	}
	const body = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return body;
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
	// "Can't read from request stream after response has been sent." Buffer the
	// explicitly size-bounded voice upload, workspace-file parts and oRPC calls
	// (apps/api can answer 401/429 before reading any of them); keep all other
	// API bodies and SSE responses streaming.
	let body: BodyInit | null = null;
	if (hasBody) {
		if (isKernelVoiceTranscriptionPath(url.pathname)) {
			body = await request.arrayBuffer();
		} else if (
			request.method === "PUT" &&
			WORKSPACE_FILE_UPLOAD_API_PATH.test(url.pathname)
		) {
			const part = await readBoundedBody(request, WORKSPACE_FILE_PART_BYTES);
			if (!part)
				return refuse(
					413,
					"This file part is too large. Retry the part from the upload instructions.",
				);
			body = part;
		} else if (isOrpcTransportPath(url.pathname)) {
			const call = await readBoundedBody(request, RPC_REQUEST_BODY_MAX_BYTES);
			if (!call)
				return refuseApi(
					url,
					413,
					"PAYLOAD_TOO_LARGE",
					"This request is too large.",
				);
			body = call;
		} else {
			body = request.body;
		}
	}
	return env.API_SERVICE.fetch(
		new Request(upstream.toString(), {
			method: request.method,
			headers,
			body,
			signal: request.signal,
			redirect: "manual",
			// Required by Node's fetch for streamed bodies; accepted by workerd.
			duplex: "half",
		} as RequestInit),
	);
}

export async function handleApiRequest({
	request,
	env,
	url,
	tenant,
	hostTenantId,
	oidcOrganization,
	startedAt,
	tenantResolvedAt,
}: {
	request: Request;
	env: OsRouterEnv;
	url: URL;
	tenant: OsTenantRoute;
	hostTenantId: string | null;
	oidcOrganization: boolean;
	startedAt: number;
	tenantResolvedAt: number;
}): Promise<Response | null> {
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
			// A local copy has no organization host or sign-in: its links belong
			// to its one organization, and its owner is who opens them.
			const localCopy = !hostTenantId && isLocalDemoOrigin(request, env);
			if (RECIPIENT_SHARE_API_PATH.test(url.pathname) || shareFileRead) {
				const recipientSession = hostTenantId
					? hostRecipientSessionCookie(
							request.headers.get("Cookie"),
							hostTenantId,
							oidcOrganization,
						)
					: null;
				if (recipientSession) headers.set("Cookie", recipientSession);
				if (localCopy)
					headers.set("Authorization", `Bearer ${LOCAL_DEMO_TOKEN}`);
			}
			return proxyApiRequest(
				new Request(request, { headers }),
				env,
				url,
				localCopy ? LOCAL_DEMO_TENANT_ID : hostTenantId,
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
	return null;
}
