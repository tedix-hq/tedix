import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import {
	buildSessionBrokerAuthorizeUrl,
	buildSessionBrokerCallbackUrl,
	buildSessionBrokerErrorCallbackUrl,
	buildSessionBrokerLoginUrl,
	SESSION_BROKER_CODE_TTL_SECONDS,
	SESSION_BROKER_LOGIN_ORIGIN,
	type SessionBrokerIntent,
} from "@tedix/auth/session-broker";
import { signedOutCookie } from "@tedix/auth/product-session-cookies";
import {
	DESCOPE_REFRESH_COOKIE,
	DESCOPE_SESSION_COOKIE,
	decodeUnverifiedJwtClaims,
	serializeCookie,
} from "@tedix/auth/web";
import {
	brokerOrigins,
	expireAuthSessionCookie,
	noStoreHeaders,
	unavailableIntentResponse,
} from "./broker-response";
import { assertFreshCustomHost, customSessionLink } from "./custom-host";
import type { BrokerEnv } from "./env";
import type {
	SessionIntentOwner,
	StoreLogoutGrantInput,
	StoreSessionGrantInput,
} from "./intent-owner";
import { startOutboundConnect } from "./outbound-connect";
import { digestReference, randomReference } from "./references";
import {
	cookieNames,
	cookieValues,
	decodeJwtClaims,
	distinctCookieValues,
	selectAuthoritativeRefreshValue,
} from "./refresh-selection";
import {
	AUTH_SESSION_COOKIE,
	AUTH_SESSION_MAX_AGE_SECONDS,
	MAX_REFRESH_TOKEN_LENGTH,
	SESSION_ID_PATTERN,
	SIGN_IN_BROWSER_COOKIE,
	SIGN_IN_BROWSER_MAX_AGE_SECONDS,
	TENANT_ID_PATTERN,
} from "./session-constants";
import {
	BROKER_REFRESH_COOKIE,
	appendRotatedRefreshCookie,
	expireProviderCookies,
	expireRefreshAndSessionCookies,
} from "./session-cookies";

async function authorizeFailure(
	intentOwner: DurableObjectStub<SessionIntentOwner>,
	intent: SessionBrokerIntent,
	error: "invalid_request" | "reauth_required" | "session_unavailable",
	clearRefresh: boolean,
	brokerHostname: string,
	osOrigin?: string,
): Promise<Response> {
	await intentOwner.fail();
	const headers = noStoreHeaders({
		Location: buildSessionBrokerErrorCallbackUrl(
			intent,
			error,
			undefined,
			osOrigin,
		),
	});
	if (clearRefresh) {
		expireRefreshAndSessionCookies(headers, brokerHostname);
		expireAuthSessionCookie(headers);
	}
	return new Response(null, { status: 302, headers });
}

async function authorizeThroughCentralLogin(
	request: Request,
	intentOwner: DurableObjectStub<SessionIntentOwner>,
	intent: SessionBrokerIntent,
	clearRefresh: boolean,
	brokerHostname: string,
	osOrigin?: string,
): Promise<Response> {
	const browser =
		signInBrowser(request.headers.get("Cookie")) ?? randomReference();
	if (
		intent.renewalSubject ||
		intent.silent ||
		!(await intentOwner.beginReauthentication(await digestReference(browser)))
	) {
		return authorizeFailure(
			intentOwner,
			intent,
			"reauth_required",
			clearRefresh,
			brokerHostname,
			osOrigin,
		);
	}
	const login = new URL(
		buildSessionBrokerLoginUrl(intent.intentId, {
			skipOrganizationPreparation: intent.operation === "outbound_connect",
			osOrigin,
		}),
	);
	// Presentation hint only. The intent owner enforces the actual deadline.
	login.searchParams.set("expires", String(intent.expiresAt));
	if (
		clearRefresh &&
		intent.surface === "os" &&
		intent.operation === "issue_session"
	)
		login.searchParams.set("organization", "1");
	const headers = noStoreHeaders({ Location: login.href });
	headers.append(
		"Set-Cookie",
		serializeCookie(SIGN_IN_BROWSER_COOKIE, browser, {
			httpOnly: true,
			maxAge: SIGN_IN_BROWSER_MAX_AGE_SECONDS,
			path: "/",
			sameSite: "Lax",
			secure: true,
		}),
	);
	if (clearRefresh) {
		expireRefreshAndSessionCookies(headers, brokerHostname);
		expireAuthSessionCookie(headers);
	}
	return new Response(null, { status: 302, headers });
}

function signInBrowser(cookieHeader: string | null): string | undefined {
	const values = distinctCookieValues(cookieHeader, SIGN_IN_BROWSER_COOKIE);
	return values.length === 1 && SESSION_ID_PATTERN.test(values[0]!)
		? values[0]
		: undefined;
}

export async function authorize(
	request: Request,
	env: BrokerEnv,
): Promise<Response> {
	const url = new URL(request.url);
	const brokerHostname = url.hostname;
	const { osOrigin, brokerOrigin } = brokerOrigins(env);
	if (request.method !== "GET" && request.method !== "POST") {
		return new Response("Method Not Allowed\n", {
			status: 405,
			headers: noStoreHeaders({ Allow: "GET, POST" }),
		});
	}
	let authenticatedSessionToken: string | undefined;
	if (request.method === "POST") {
		const origin = request.headers.get("Origin");
		const redirectedSameSitePost =
			origin === "null" &&
			request.headers.get("Sec-Fetch-Site") === "same-site";
		if (
			origin !== (osOrigin ?? SESSION_BROKER_LOGIN_ORIGIN) &&
			!redirectedSameSitePost
		) {
			return new Response("Invalid authorization origin\n", {
				status: 403,
				headers: noStoreHeaders(),
			});
		}
		const form = await request.formData();
		const submittedSessions = form.getAll("session_token");
		const submitted = submittedSessions[0];
		if (
			submittedSessions.length !== 1 ||
			typeof submitted !== "string" ||
			submitted.length === 0 ||
			submitted.length > MAX_REFRESH_TOKEN_LENGTH
		) {
			return new Response("Invalid authenticated session\n", {
				status: 400,
				headers: noStoreHeaders(),
			});
		}
		authenticatedSessionToken = submitted;
	}
	const destination = request.headers.get("Sec-Fetch-Dest");
	const renewalFrame =
		request.method === "GET" &&
		destination === "iframe" &&
		request.headers.get("Sec-Fetch-Site") === "same-site";
	if (destination !== "document" && !renewalFrame) {
		return new Response("Top-level navigation required\n", {
			status: 400,
			headers: noStoreHeaders({ "Content-Type": "text/plain; charset=utf-8" }),
		});
	}
	const intentId = url.searchParams.get("intent") ?? "";
	try {
		buildSessionBrokerAuthorizeUrl(intentId, brokerOrigin);
	} catch {
		return new Response("Invalid session request\n", {
			status: 400,
			headers: noStoreHeaders({ "Content-Type": "text/plain; charset=utf-8" }),
		});
	}
	const intentOwner = durableObjectStubByName(
		env.SESSION_INTENTS,
		env,
		intentId,
	);
	const intent = await intentOwner.readPending();
	if (!intent) {
		return unavailableIntentResponse(osOrigin ?? SESSION_BROKER_LOGIN_ORIGIN);
	}
	if (renewalFrame !== (intent.renewalSubject !== undefined)) {
		return new Response("Invalid session request\n", {
			status: 400,
			headers: noStoreHeaders(),
		});
	}
	try {
		await assertFreshCustomHost(env.API_SERVICE, intent);
	} catch {
		await intentOwner.fail();
		return unavailableIntentResponse(osOrigin ?? SESSION_BROKER_LOGIN_ORIGIN);
	}
	const cookieHeader = request.headers.get("Cookie");
	// A sign-in form's result counts only from the browser that was sent to that
	// form. The desktop app's hand-over from the normal browser opens no form.
	const formBrowser = authenticatedSessionToken
		? await intentOwner.formBrowser()
		: null;
	const desktopHandOver =
		!formBrowser &&
		request.headers.get("User-Agent")?.includes("TedixDesktop/");
	if (authenticatedSessionToken && !desktopHandOver) {
		const browser = signInBrowser(cookieHeader);
		if (!formBrowser) {
			// No form was opened for this request: open one now.
			const response = await authorizeThroughCentralLogin(
				request,
				intentOwner,
				intent,
				false,
				brokerHostname,
				osOrigin,
			);
			expireProviderCookies(response.headers, brokerHostname);
			return response;
		}
		if (!browser || (await digestReference(browser)) !== formBrowser) {
			// The browser that asked can still finish, and a session this browser
			// already has stays.
			const headers = noStoreHeaders({
				Location: buildSessionBrokerErrorCallbackUrl(
					intent,
					"invalid_request",
					undefined,
					osOrigin,
				),
			});
			expireProviderCookies(headers, brokerHostname);
			return new Response(null, { status: 302, headers });
		}
	}
	if (intent.newForm && !authenticatedSessionToken) {
		return authorizeThroughCentralLogin(
			request,
			intentOwner,
			intent,
			false,
			brokerHostname,
			osOrigin,
		);
	}
	const brokerRefreshValues = cookieValues(cookieHeader, BROKER_REFRESH_COOKIE);
	// Without a form result, Descope's cookie counts beside the broker's own.
	const descopeRefreshValues =
		authenticatedSessionToken ||
		brokerRefreshValues.length > 0 ||
		intent.operation === "logout"
			? cookieValues(cookieHeader, DESCOPE_REFRESH_COOKIE)
			: [];
	if (brokerRefreshValues.length > 1 || descopeRefreshValues.length > 1) {
		console.info(
			JSON.stringify({
				eventCode: "session_duplicate_refresh_cookies",
				brokerRefreshCookieCount: brokerRefreshValues.length,
				descopeRefreshCookieCount: descopeRefreshValues.length,
			}),
		);
	}
	// The broker deliberately writes both names on every rotation: `TEDIX_DSR`
	// as its steady-state authority and a Descope-identity `DSR` twin so
	// authenticated Descope flows (consent, step-up) can hydrate. A flow-side
	// rotation replaces the twin in place, so the two families can legitimately
	// diverge by exactly one issuance; selection resolves that by newest
	// same-subject issuance rather than preferring either name blindly.
	const refreshValues = selectAuthoritativeRefreshValue(
		brokerRefreshValues,
		descopeRefreshValues,
		authenticatedSessionToken,
	);
	if (intent.operation !== "logout" && refreshValues.length !== 1) {
		console.info(
			JSON.stringify({
				eventCode: "session_refresh_cookie_unavailable",
				operation: intent.operation,
				refreshCookieCount: refreshValues.length,
				brokerRefreshCookieCount: brokerRefreshValues.length,
				descopeRefreshCookieCount: descopeRefreshValues.length,
				cookieNames: cookieNames(request.headers.get("Cookie")),
			}),
		);
		return authorizeThroughCentralLogin(
			request,
			intentOwner,
			intent,
			refreshValues.length > 1,
			brokerHostname,
			osOrigin,
		);
	}
	if (
		intent.renewalSubject &&
		decodeUnverifiedJwtClaims(refreshValues[0]!)?.sub !== intent.renewalSubject
	) {
		return authorizeFailure(
			intentOwner,
			intent,
			"reauth_required",
			false,
			brokerHostname,
			osOrigin,
		);
	}
	if (intent.operation === "outbound_connect") {
		return startOutboundConnect(request, env, intent, refreshValues[0]!);
	}
	const sessionValues = distinctCookieValues(
		request.headers.get("Cookie"),
		AUTH_SESSION_COOKIE,
	);
	if (
		intent.operation !== "logout" &&
		!authenticatedSessionToken &&
		sessionValues.length > 1
	) {
		return authorizeFailure(
			intentOwner,
			intent,
			"invalid_request",
			false,
			brokerHostname,
			osOrigin,
		);
	}
	const descopeSessionValues = distinctCookieValues(
		request.headers.get("Cookie"),
		DESCOPE_SESSION_COOKIE,
	);
	if (
		intent.operation !== "logout" &&
		!authenticatedSessionToken &&
		descopeSessionValues.length > 1
	) {
		return authorizeFailure(
			intentOwner,
			intent,
			"invalid_request",
			true,
			brokerHostname,
			osOrigin,
		);
	}
	const previousSessionId =
		sessionValues.length === 1 && SESSION_ID_PATTERN.test(sessionValues[0]!)
			? sessionValues[0]
			: undefined;
	const traceId = randomReference();
	if (intent.operation === "logout") {
		// Browser sign-out still applies if the refresh cookie is already gone.
		if (previousSessionId && intent.surface === "os") {
			await durableObjectStubByName(
				env.SESSION_ROTATION,
				env,
				previousSessionId,
			).endCustomSessions();
		}
		if (refreshValues.length === 1 && sessionValues.length <= 1) {
			const logoutSessionId = previousSessionId ?? randomReference();
			await durableObjectStubByName(
				env.SESSION_ROTATION,
				env,
				logoutSessionId,
			).logout({
				refreshToken: refreshValues[0]!,
				traceId,
			});
		}
		const invalidated = await env.API_SERVICE.fetch(
			new Request("https://api.internal/__internal/identity-cache/invalidate", {
				method: "POST",
			}),
		);
		await invalidated.body?.cancel();
		if (!invalidated.ok) throw new Error("Identity cache invalidation failed");
		const code = randomReference();
		const codeExpiresAt =
			Math.floor(Date.now() / 1000) + SESSION_BROKER_CODE_TTL_SECONDS;
		const grant: StoreLogoutGrantInput = {
			codeExpiresAt,
			codeHash: await digestReference(code),
		};
		if (!(await intentOwner.storeLogoutGrant(grant))) {
			return authorizeFailure(
				intentOwner,
				intent,
				"session_unavailable",
				true,
				brokerHostname,
				osOrigin,
			);
		}
		const headers = noStoreHeaders({
			Location: buildSessionBrokerCallbackUrl(
				intent,
				code,
				undefined,
				osOrigin,
			),
		});
		expireRefreshAndSessionCookies(headers, brokerHostname);
		expireAuthSessionCookie(headers);
		// An independent installation has one OS host, which clears its own session.
		if (intent.surface === "os" && !osOrigin) {
			headers.append(
				"Set-Cookie",
				signedOutCookie(
					Math.floor(Date.now() / 1000),
					AUTH_SESSION_MAX_AGE_SECONDS,
				),
			);
		}
		return new Response(null, { status: 302, headers });
	}
	// First login carries no TEDIX_AUTH_SESSION_ID yet. A random per-request
	// fallback would route concurrent authorize requests that share one DS
	// refresh cookie to different SessionRotationOwner objects, so the
	// per-object single-flight never engages and each object presents the same
	// DSR to Descope's rotation endpoint — tripping refresh-token-family replay
	// protection (E064006). Derive a stable id from the presented refresh cookie
	// instead: every concurrent rotation of one DSR converges on a single owner
	// that serializes and coalesces them. Uses the same one-way SHA-256 digest as
	// correlation/state, so the raw token never appears in the id, and the digest
	// satisfies SESSION_ID_PATTERN so the id round-trips through the cookie.
	const browserSessionId =
		!authenticatedSessionToken && previousSessionId
			? previousSessionId
			: await digestReference(refreshValues[0]!);
	const rotationOwner = durableObjectStubByName(
		env.SESSION_ROTATION,
		env,
		browserSessionId,
	);
	const rotated =
		intent.operation === "issue_session"
			? await rotationOwner.rotate({
					refreshToken: refreshValues[0]!,
					tenantId: intent.tenantId!,
					traceId,
				})
			: await rotationOwner.resume({
					refreshToken: refreshValues[0]!,
					sessionToken: intent.renewalSubject
						? undefined
						: (authenticatedSessionToken ?? descopeSessionValues[0]),
					traceId,
				});
	if (!rotated.ok) {
		return authorizeThroughCentralLogin(
			request,
			intentOwner,
			intent,
			rotated.clearRefreshCookie,
			brokerHostname,
			osOrigin,
		);
	}
	const claims = decodeJwtClaims(rotated.sessionToken);
	const grantedTenantId =
		intent.operation === "issue_session"
			? intent.tenantId
			: typeof claims?.dct === "string"
				? claims.dct
				: null;
	if (
		!claims?.sub ||
		(intent.renewalSubject !== undefined &&
			claims.sub !== intent.renewalSubject) ||
		(grantedTenantId !== null &&
			(!TENANT_ID_PATTERN.test(grantedTenantId) ||
				claims.dct !== grantedTenantId)) ||
		(intent.operation === "issue_session" && grantedTenantId === null) ||
		!Number.isInteger(claims.exp) ||
		(claims.exp ?? 0) <= Math.floor(Date.now() / 1000)
	) {
		console.warn(
			JSON.stringify({
				event: "session_authorize_failed",
				reason: "invalid_session_claims",
				traceId,
			}),
		);
		return authorizeFailure(
			intentOwner,
			intent,
			"session_unavailable",
			true,
			brokerHostname,
			osOrigin,
		);
	}
	const code = randomReference();
	const codeExpiresAt =
		Math.floor(Date.now() / 1000) + SESSION_BROKER_CODE_TTL_SECONDS;
	if (intent.customHost) {
		const link = await customSessionLink(
			env,
			intent.targetOrigin,
			rotated.sessionToken,
		);
		await link.bindCustomSession(browserSessionId, claims.exp!);
	}
	const grant: StoreSessionGrantInput = {
		codeExpiresAt,
		codeHash: await digestReference(code),
		sessionExpiresAt: claims.exp!,
		sessionJwt: rotated.sessionToken,
		subject: claims.sub,
		tenantId: grantedTenantId,
	};
	if (!(await intentOwner.storeSessionGrant(grant))) {
		console.warn(
			JSON.stringify({
				event: "session_authorize_failed",
				reason: "grant_not_stored",
				traceId,
			}),
		);
		return authorizeFailure(
			intentOwner,
			intent,
			"session_unavailable",
			false,
			brokerHostname,
			osOrigin,
		);
	}

	const headers = noStoreHeaders({
		Location: buildSessionBrokerCallbackUrl(intent, code, undefined, osOrigin),
	});
	// Retire the old custom-host sessions before the browser loses their family ID.
	if (previousSessionId && previousSessionId !== browserSessionId) {
		await durableObjectStubByName(
			env.SESSION_ROTATION,
			env,
			previousSessionId,
		).endCustomSessions();
	}
	headers.append(
		"Set-Cookie",
		serializeCookie(AUTH_SESSION_COOKIE, browserSessionId, {
			httpOnly: true,
			maxAge: AUTH_SESSION_MAX_AGE_SECONDS,
			path: "/",
			sameSite: "Lax",
			secure: true,
		}),
	);
	appendRotatedRefreshCookie(headers, rotated, brokerHostname);
	return new Response(null, { status: 302, headers });
}
