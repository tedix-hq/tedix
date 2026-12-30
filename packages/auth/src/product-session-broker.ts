import {
	assertSessionBrokerRedirectPath,
	assertSessionBrokerBoundTargetOrigin,
	type SessionBrokerCustomHost,
	type SessionBrokerOperation,
	type SessionBrokerRpc,
	type SessionBrokerSurface,
	STARTED_ELSEWHERE_ERROR,
} from "./session-broker";
import { escapeHtml } from "@tedix/chat-transport/escape-html";
import { publicPageStyles } from "@tedix/design-tokens/public-page";
import { expireCookie, secureCookie } from "./product-session-cookies";
import {
	correlationCookie,
	parseCorrelation,
	type ProductSessionCorrelation,
	randomState,
	stateHash,
} from "./product-session-correlation";

export interface ProductSessionBrokerOptions {
	customHost?: SessionBrokerCustomHost;
	broker: SessionBrokerRpc;
	correlationCookie: `__Host-${string}`;
	failureRedirectPath?: string;
	/** Exact OS origin from the installation manifest, when independently hosted. */
	installationOsOrigin?: string;
	productCookie: `__Host-${string}`;
	requireSameOriginStart?: boolean;
	surface: SessionBrokerSurface;
}

export interface StartProductSessionBrokerInput extends ProductSessionBrokerOptions {
	renewalSubject?: string;
	silent?: true;
	newForm?: true;
	operation: SessionBrokerOperation;
	redirectPath: string;
	request: Request;
	tenantId: string | null;
}

export interface FinishProductSessionBrokerInput extends ProductSessionBrokerOptions {
	/** Server-owned destination for a successful logout with no explicit path. */
	defaultLogoutRedirect?: string;
	preserveSessionOnFailure?: boolean;
	currentSubject?: string;
	request: Request;
}

function redirectResponse(location: string, headers = new Headers()): Response {
	headers.set("Location", location);
	headers.set("Cache-Control", "no-store");
	headers.set("Referrer-Policy", "no-referrer");
	headers.set("X-Content-Type-Options", "nosniff");
	return new Response(null, { status: 302, headers });
}

function headerHasOrigin(
	value: string | null,
	expectedOrigin: string,
): boolean {
	if (!value) return false;
	try {
		return new URL(value).origin === expectedOrigin;
	} catch {
		return false;
	}
}

export async function startProductSessionBroker(
	input: StartProductSessionBrokerInput,
): Promise<Response> {
	if (
		input.request.method !== "GET" &&
		input.request.method !== "HEAD" &&
		input.request.method !== "POST"
	) {
		return new Response("Method Not Allowed\n", {
			status: 405,
			headers: { Allow: "GET, HEAD, POST", "Cache-Control": "no-store" },
		});
	}
	if (input.requireSameOriginStart) {
		const requestOrigin = new URL(input.request.url).origin;
		const fetchSite = input.request.headers.get("Sec-Fetch-Site");
		const origin = input.request.headers.get("Origin");
		const referer = input.request.headers.get("Referer");
		const originValid = origin === null || origin === requestOrigin;
		const refererValid =
			referer === null || headerHasOrigin(referer, requestOrigin);
		const sameOriginProvenance =
			fetchSite === "same-origin" ||
			fetchSite === "none" ||
			origin === requestOrigin ||
			headerHasOrigin(referer, requestOrigin);
		if (!originValid || !refererValid || !sameOriginProvenance) {
			return new Response("Forbidden\n", {
				status: 403,
				headers: { "Cache-Control": "no-store" },
			});
		}
	}
	const targetOrigin = assertSessionBrokerBoundTargetOrigin(
		input.surface,
		new URL(input.request.url).origin,
		input.installationOsOrigin,
		input.customHost,
	);
	const redirectPath = assertSessionBrokerRedirectPath(
		input.redirectPath,
		targetOrigin,
	);
	const state = randomState();
	const result = await input.broker.createIntent({
		customHost: input.customHost,
		operation: input.operation,
		...(input.renewalSubject && { renewalSubject: input.renewalSubject }),
		...(input.silent && { silent: input.silent }),
		...(input.newForm && { newForm: input.newForm }),
		redirectPath,
		stateHash: await stateHash(state),
		targetOrigin,
		tenantId: input.tenantId,
	});
	const correlation: ProductSessionCorrelation = {
		customHost: input.customHost,
		expiresAt: result.expiresAt,
		intentId: result.intentId,
		operation: input.operation,
		redirectPath,
		...(input.silent && { silent: input.silent }),
		state,
		targetOrigin,
		tenantId: input.tenantId,
		version: 1,
	};
	const headers = new Headers();
	headers.append(
		"Set-Cookie",
		correlationCookie(input.correlationCookie, correlation),
	);
	if (input.operation === "logout") {
		headers.append("Set-Cookie", expireCookie(input.productCookie));
	}
	const response = redirectResponse(result.authorizeUrl, headers);
	// A freshly authenticated product sends its Descope token pair in a
	// same-origin form POST. Preserve that body only across the fixed broker
	// redirect so the configured broker auth host can adopt the new refresh family without a
	// second login or a rotation attempt against an already-consumed DSR.
	if (input.request.method === "POST") {
		return new Response(null, { status: 307, headers: response.headers });
	}
	return response;
}

/**
 * Same-origin bounce document in front of the start verb.
 *
 * `startProductSessionBroker` accepts only same-origin provenance. A signed-out
 * human arriving from another site (Slack, email, a search result) carries
 * cross-site `Sec-Fetch-Site` and a foreign `Referer`, and a 302 from the
 * product Worker preserves both — so redirecting that navigation straight to
 * `start` ends in a bare 403. This document is the fix that keeps the gate
 * intact: it is served on the product origin and immediately navigates itself
 * to `start`, so the request the broker sees was issued BY a same-origin
 * document and its provenance headers are real evidence, not an exemption.
 *
 * It carries only an already-validated relative `redirect_to`. It never relays
 * `operation`, a tenant selection, or a POST body — the inputs the same-origin
 * gate exists to protect — so a cross-site link to this document can do no
 * more than a cross-site link to any product page already could: ask the
 * visitor's own auth-host session for that page. No script is required; meta
 * refresh is a document-initiated navigation and needs no CSP allowance.
 */
const CONTINUE_SIGN_IN_CSS = publicPageStyles(`
main { display: grid; min-height: 100dvh; grid-template-columns: minmax(0, 28rem); align-content: safe center; justify-content: center; justify-items: center; gap: 16px; padding: 24px; text-align: center; overflow-wrap: anywhere; }
p { margin: 0; color: var(--color-text-secondary); line-height: 1.5; }
a { color: var(--color-brand-600); text-underline-offset: 3px; }
`);

export function continueProductSessionBroker(input: {
	customHost?: SessionBrokerCustomHost;
	installationOsOrigin?: string;
	redirectPath: string;
	request: Request;
	startPath: string;
	surface: SessionBrokerSurface;
}): Response {
	if (input.request.method !== "GET" && input.request.method !== "HEAD") {
		return new Response("Method Not Allowed\n", {
			status: 405,
			headers: { Allow: "GET, HEAD", "Cache-Control": "no-store" },
		});
	}
	const targetOrigin = assertSessionBrokerBoundTargetOrigin(
		input.surface,
		new URL(input.request.url).origin,
		input.installationOsOrigin,
		input.customHost,
	);
	const redirectPath = assertSessionBrokerRedirectPath(
		input.redirectPath,
		targetOrigin,
	);
	const start = new URL(input.startPath, targetOrigin);
	start.searchParams.set("redirect_to", redirectPath);
	const href = escapeHtml(`${start.pathname}${start.search}`);
	const body = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta http-equiv="refresh" content="0; url=${href}">
<title>Signing in to Tedix</title>
<style>${CONTINUE_SIGN_IN_CSS}</style>
</head>
<body>
<main>
<strong>Tedix</strong>
<p role="status">Signing in&hellip;</p>
<p><a href="${href}">Continue</a> if you are not redirected.</p>
</main>
</body>
</html>
`;
	return new Response(input.request.method === "HEAD" ? null : body, {
		status: 200,
		headers: {
			"Cache-Control": "no-store",
			"Content-Type": "text/html; charset=utf-8",
			"Referrer-Policy": "same-origin",
		},
	});
}

// The broker's error code is copied onto the product login page, so only
// known codes pass through; a crafted callback cannot inject display text.
const BROKER_CALLBACK_ERRORS = new Set([
	"access_denied",
	"login_required",
	"reauth_required",
	"session_unavailable",
	"invalid_request",
]);

function callbackFailure(
	correlationCookie: string,
	productCookie: string | null,
	correlation: ProductSessionCorrelation | null,
	error: string,
	failureRedirectPath: string | undefined,
	requestOrigin: string,
): Response {
	// Failed exchanges return to the fixed product recovery surface rather than
	// a deep link that could immediately trigger another broker resume. A silent
	// attempt returns to its own page, which reads `error` and never retries.
	const location = new URL(
		failureRedirectPath ?? "/login",
		correlation?.targetOrigin ?? requestOrigin,
	);
	location.searchParams.set("error", error);
	const headers = new Headers();
	headers.append("Set-Cookie", expireCookie(correlationCookie));
	// Interactive recovery clears the prior session to avoid a redirect loop.
	// Background renewal leaves a still-valid product session usable.
	if (productCookie) headers.append("Set-Cookie", expireCookie(productCookie));
	return redirectResponse(`${location.pathname}${location.search}`, headers);
}

export async function finishProductSessionBroker(
	input: FinishProductSessionBrokerInput,
): Promise<Response> {
	if (input.request.method !== "GET" && input.request.method !== "HEAD") {
		return new Response("Method Not Allowed\n", {
			status: 405,
			headers: { Allow: "GET, HEAD", "Cache-Control": "no-store" },
		});
	}
	const url = new URL(input.request.url);
	const failedSessionCookie = input.preserveSessionOnFailure
		? null
		: input.productCookie;
	const correlation = parseCorrelation(
		input.request.headers.get("Cookie"),
		input.correlationCookie,
	);
	if (
		!correlation ||
		correlation.targetOrigin !== url.origin ||
		correlation.customHost?.organizationId !==
			input.customHost?.organizationId ||
		correlation.customHost?.tenantId !== input.customHost?.tenantId
	) {
		return callbackFailure(
			input.correlationCookie,
			failedSessionCookie,
			correlation,
			// No correlation at all: this browser never started the sign-in, as
			// when an emailed link is opened on another device.
			correlation ? "invalid_request" : STARTED_ELSEWHERE_ERROR,
			input.failureRedirectPath,
			url.origin,
		);
	}
	try {
		assertSessionBrokerBoundTargetOrigin(
			input.surface,
			correlation.targetOrigin,
			input.installationOsOrigin,
			input.customHost,
		);
		assertSessionBrokerRedirectPath(
			correlation.redirectPath,
			correlation.targetOrigin,
		);
	} catch {
		return callbackFailure(
			input.correlationCookie,
			failedSessionCookie,
			null,
			"invalid_request",
			input.failureRedirectPath,
			url.origin,
		);
	}
	const failureRedirectPath = correlation.silent
		? correlation.redirectPath
		: input.failureRedirectPath;
	const brokerError = url.searchParams.get("error");
	if (brokerError) {
		return callbackFailure(
			input.correlationCookie,
			failedSessionCookie,
			correlation,
			BROKER_CALLBACK_ERRORS.has(brokerError) ? brokerError : "invalid_request",
			failureRedirectPath,
			url.origin,
		);
	}
	const intentId = url.searchParams.get("intent");
	const code = url.searchParams.get("code");
	if (!intentId || !code || intentId !== correlation.intentId) {
		return callbackFailure(
			input.correlationCookie,
			failedSessionCookie,
			correlation,
			"invalid_request",
			failureRedirectPath,
			url.origin,
		);
	}
	try {
		const result = await input.broker.exchangeCode({
			customHost: correlation.customHost,
			code,
			intentId,
			stateHash: await stateHash(correlation.state),
			targetOrigin: correlation.targetOrigin,
			tenantId: correlation.tenantId,
		});
		const headers = new Headers();
		headers.append("Set-Cookie", expireCookie(input.correlationCookie));
		let destination = correlation.redirectPath;
		if (correlation.operation === "logout") {
			if (result.kind !== "logout")
				throw new Error("Unexpected session result");
			headers.append("Set-Cookie", expireCookie(input.productCookie));
			if (destination === "/" && input.defaultLogoutRedirect)
				destination = input.defaultLogoutRedirect;
		} else {
			if (result.kind !== "session")
				throw new Error("Unexpected logout result");
			if (
				input.preserveSessionOnFailure &&
				result.subject !== input.currentSubject
			) {
				throw new Error("Renewal session user mismatch");
			}
			if (
				(correlation.operation === "issue_session" || correlation.customHost) &&
				result.tenantId !== correlation.tenantId
			) {
				throw new Error("Broker tenant mismatch");
			}
			headers.append(
				"Set-Cookie",
				secureCookie(
					input.productCookie,
					result.sessionJwt,
					Math.max(1, result.expiresAt - Math.floor(Date.now() / 1000)),
				),
			);
		}
		return redirectResponse(destination, headers);
	} catch {
		return callbackFailure(
			input.correlationCookie,
			failedSessionCookie,
			correlation,
			"session_unavailable",
			failureRedirectPath,
			url.origin,
		);
	}
}
