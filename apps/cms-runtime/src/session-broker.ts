import { mountSessionBroker } from "@tedix/auth/mount-session-broker";
import { resolveProductSession } from "@tedix/auth/product-session-cookies";
import {
	buildSurfaceUrl,
	platformDomainForEnvironment,
} from "@tedix/tenant-directory";
import {
	CMS_BROKER_CALLBACK_PATH,
	CMS_BROKER_CONTINUE_PATH,
	CMS_BROKER_SESSION_COOKIE,
	CMS_BROKER_START_PATH,
	CMS_FORWARDED_USER_AUTH_HEADER,
	type CmsSessionBrokerEnv,
	safeAdminRedirect,
} from "./session-broker-config";
import { constantTimeEquals } from "./tenant-internal-auth";
import {
	CMS_HUMAN_ASSERTION_HEADER,
	CMS_HUMAN_IDENTITY_HEADER,
} from "./tenant-human-auth";

function isBrowserAdminNavigation(request: Request, url: URL): boolean {
	if (!url.pathname.startsWith("/_emdash/admin")) return false;
	if (request.method !== "GET" && request.method !== "HEAD") return false;
	const accept = request.headers.get("Accept") ?? "";
	return !accept || accept.includes("text/html") || accept.includes("*/*");
}

export async function handleCmsSessionBroker(
	request: Request,
	env: CmsSessionBrokerEnv,
	tenantId: string,
	tenantSlug: string,
): Promise<Response | null> {
	const url = new URL(request.url);
	const canonicalOrigin = buildSurfaceUrl("cms", tenantSlug, {
		platformDomain: platformDomainForEnvironment(
			env.ENVIRONMENT ?? "production",
		),
	});
	if (!canonicalOrigin)
		return new Response("Invalid CMS tenant\n", { status: 503 });
	if (url.origin !== canonicalOrigin) {
		const brokerPath =
			url.pathname === CMS_BROKER_START_PATH ||
			url.pathname === CMS_BROKER_CALLBACK_PATH ||
			url.pathname === CMS_BROKER_CONTINUE_PATH ||
			url.pathname === "/_emdash/api/auth/logout";
		if (!brokerPath && !isBrowserAdminNavigation(request, url)) return null;
		const location = new URL(`${url.pathname}${url.search}`, canonicalOrigin);
		return new Response(null, {
			status: 302,
			headers: {
				"Cache-Control": "no-store",
				Location: location.toString(),
				"Referrer-Policy": "no-referrer",
			},
		});
	}
	const broker = env.CMS_SESSION_BROKER;
	const mounted = broker ? mountSessionBroker("cms", broker) : null;
	if (url.pathname === CMS_BROKER_CALLBACK_PATH) {
		if (!mounted)
			return new Response("Session broker unavailable\n", { status: 503 });
		return mounted.finish(request);
	}
	if (url.pathname === CMS_BROKER_CONTINUE_PATH) {
		if (!mounted)
			return new Response("Session broker unavailable\n", { status: 503 });
		return mounted.continue({
			redirectPath: safeAdminRedirect(url.searchParams.get("redirect_to")),
			request,
		});
	}
	if (
		url.pathname === CMS_BROKER_START_PATH ||
		url.pathname === "/_emdash/api/auth/logout"
	) {
		if (!mounted)
			return new Response("Session broker unavailable\n", { status: 503 });
		const logout = url.pathname === "/_emdash/api/auth/logout";
		return mounted.start({
			operation: logout ? "logout" : "issue_session",
			redirectPath: logout
				? "/_emdash/admin/login"
				: safeAdminRedirect(url.searchParams.get("redirect_to")),
			request,
			tenantId: logout ? null : tenantId,
		});
	}
	if (!isBrowserAdminNavigation(request, url)) return null;

	const session = resolveProductSession(
		request.headers.get("Cookie"),
		CMS_BROKER_SESSION_COOKIE,
	);
	if (!session) {
		const redirect = new URL(CMS_BROKER_CONTINUE_PATH, url.origin);
		redirect.searchParams.set(
			"redirect_to",
			url.pathname === "/_emdash/admin/login"
				? "/_emdash/admin"
				: `${url.pathname}${url.search}`,
		);
		return Response.redirect(redirect.toString(), 302);
	}
	if (url.pathname === "/_emdash/admin/login") {
		return new Response(null, {
			status: 302,
			headers: {
				"Cache-Control": "no-store",
				Location: `${canonicalOrigin}/_emdash/admin`,
				"Referrer-Policy": "no-referrer",
			},
		});
	}
	return null;
}

function stripCmsSessionCookies(cookieHeader: string | null): string | null {
	const retained = (cookieHeader ?? "")
		.split(";")
		.map((part) => part.trim())
		.filter(Boolean)
		.filter((part) => {
			const name = part.split("=", 1)[0];
			return name !== "DS" && name !== CMS_BROKER_SESSION_COOKIE;
		});
	return retained.length > 0 ? retained.join("; ") : null;
}

/**
 * Move a host-only CMS product session across the Worker Loader boundary as an
 * internal-only canonical `DS` cookie. Emdash reserves `Authorization: Bearer`
 * for its own PAT/OAuth tokens before external-auth providers run, so a Descope
 * JWT in that header is rejected without reaching our verifier. The host-only
 * product cookie never enters the tenant isolate. An authenticated Studio
 * request can instead carry its caller's DS JWT through a separate attestation
 * that is consumed here; the tenant never receives the shared secret or an
 * internal-admin credential. An explicit caller Bearer remains authoritative.
 */
export function withCmsProductSession(
	request: Request,
	sharedInternalAuthToken?: string,
): Request {
	const cookieHeader = request.headers.get("Cookie");
	const session = resolveProductSession(
		cookieHeader,
		CMS_BROKER_SESSION_COOKIE,
	);
	const forwardedAuth = request.headers.get(CMS_FORWARDED_USER_AUTH_HEADER);
	const authenticatedForward =
		sharedInternalAuthToken &&
		forwardedAuth &&
		constantTimeEquals(forwardedAuth, sharedInternalAuthToken);
	const forwardedSessions = (cookieHeader ?? "")
		.split(";")
		.map((part) => part.trim())
		.filter((part) => part.startsWith("DS="));
	const headers = new Headers(request.headers);
	// The shared attestation must never cross into a tenant isolate. An empty
	// value reliably neutralizes the original header when Request init headers
	// are merged rather than replaced by the local runtime.
	if (forwardedAuth !== null) headers.set(CMS_FORWARDED_USER_AUTH_HEADER, "");
	// These are minted only by the parent after tenant and active bundle lookup.
	if (headers.has(CMS_HUMAN_IDENTITY_HEADER))
		headers.set(CMS_HUMAN_IDENTITY_HEADER, "");
	if (headers.has(CMS_HUMAN_ASSERTION_HEADER))
		headers.set(CMS_HUMAN_ASSERTION_HEADER, "");
	const retainedCookies = stripCmsSessionCookies(cookieHeader);
	if (retainedCookies) headers.set("Cookie", retainedCookies);
	else headers.delete("Cookie");
	const canonicalSession = session
		? `DS=${encodeURIComponent(session)}`
		: authenticatedForward && forwardedSessions.length === 1
			? forwardedSessions[0]
			: null;
	if (!headers.has("Authorization") && canonicalSession) {
		headers.set(
			"Cookie",
			retainedCookies
				? `${retainedCookies}; ${canonicalSession}`
				: canonicalSession,
		);
	}
	return new Request(request, { headers });
}
