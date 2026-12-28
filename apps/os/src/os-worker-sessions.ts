import { OIDC_SESSION_COOKIE } from "@tedix/auth/oidc-cookies";
import { decodeUnverifiedJwtClaims } from "@tedix/auth/web";
import {
	isLocalDemoProject,
	isLoopbackUrl,
	LOCAL_DEMO_TOKEN,
} from "@tedix/auth/local-demo";
import {
	canonicalizeProductSessionCookieHeader,
	dropSignedOutSessions,
	resolveProductSession,
} from "@tedix/auth/product-session-cookies";
import {
	CLI_BROKER_SESSION_COOKIE,
	OS_BROKER_SESSION_COOKIE,
} from "./auth/session-broker";
import type { OsRouterEnv } from "./worker";

/**
 * Kept only on the Worker-side request between product-session normalization
 * and the collaboration presence projection. It must never leave for the DO.
 */
export const COLLAB_VERIFIED_SESSION_HEADER = "X-Tedix-Collab-Verified-Session";

/**
 * Signing out on one OS host ends the sessions this browser still holds for
 * the launcher and for other organizations. Applied once, before any route
 * reads a session.
 */
export function withoutSignedOutSessions(request: Request): Request {
	const cookie = request.headers.get("Cookie");
	const kept = dropSignedOutSessions(cookie, [
		OS_BROKER_SESSION_COOKIE,
		CLI_BROKER_SESSION_COOKIE,
	]);
	return withCookieHeader(request, kept);
}

/** A custom host cannot receive the platform sign-out cookie. Check its
 * host-only session before any route uses it, including API proxies. */
export async function checkCustomSession(
	request: Request,
	env: OsRouterEnv,
): Promise<Request> {
	const cookie = request.headers.get("Cookie");
	const session = resolveProductSession(cookie, OS_BROKER_SESSION_COOKIE);
	if (!session) return request;
	if (
		await env.OS_SESSION_BROKER?.customSessionActive?.(
			new URL(request.url).origin,
			session,
		)
	)
		return request;
	const kept = cookie!
		.split(";")
		.filter((part) => !part.trim().startsWith(OS_BROKER_SESSION_COOKIE + "="))
		.join(";");
	return withCookieHeader(request, kept);
}

function withCookieHeader(request: Request, kept: string | null): Request {
	if (kept === request.headers.get("Cookie")) return request;
	const headers = new Headers(request.headers);
	if (kept) headers.set("Cookie", kept);
	else headers.delete("Cookie");
	return new Request(request, { headers });
}

export function withBrokerApiSession(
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
export function hostRecipientSessionCookie(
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
export function productSessionMatchesTenant(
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
export function reportedUserIdFromSession(
	request: Request,
): string | undefined {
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

export function withCollabSession(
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

export function isLocalDemoOrigin(request: Request, env: OsRouterEnv): boolean {
	return (
		env.TEDIX_LOCAL_DEMO_ENABLED === "true" &&
		isLocalDemoProject(env.DESCOPE_PROJECT_ID) &&
		isLoopbackUrl(request.url)
	);
}

export function withLocalDemoAuthorization(
	request: Request,
	env: OsRouterEnv,
): Request | null {
	if (!isLocalDemoOrigin(request, env)) return null;
	const headers = new Headers(request.headers);
	headers.set("Authorization", `Bearer ${LOCAL_DEMO_TOKEN}`);
	return new Request(request, { headers });
}
