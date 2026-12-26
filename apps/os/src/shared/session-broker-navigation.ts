import type { OsIdentity } from "@/lib/os-identity-context";

export type BrokerPrefix = "/auth/session-broker" | "/cli/session-broker";

export interface BrokerStatus {
	authenticated: boolean;
	expiresAt?: number | null;
	renewalRequired?: boolean;
	subject?: string;
	user?: OsIdentity;
}

/**
 * Build a session-broker start path. Every surface that bounces through the
 * broker (resume, login handoff, invitation, CLI select, logout) constructs
 * this one shape; keep the parameter set here so the broker's query contract
 * has a single client-side author.
 */
export function buildBrokerStartPath(
	brokerPrefix: BrokerPrefix,
	options: {
		operation?: "logout";
		redirectTo?: string;
		/** Come back with `?error` instead of opening the central login page. */
		silent?: boolean;
		tenantId?: string;
	} = {},
): string {
	const params = new URLSearchParams();
	if (options.operation) params.set("operation", options.operation);
	if (options.silent) params.set("prompt", "none");
	if (options.tenantId) params.set("tenant_id", options.tenantId);
	if (options.redirectTo !== undefined) {
		params.set("redirect_to", options.redirectTo);
	}
	const query = params.toString();
	return `${brokerPrefix}/start${query ? `?${query}` : ""}`;
}

/** Broker-driven sign-out for any authenticated OS host. */
export const OS_LOGOUT_PATH = buildBrokerStartPath("/auth/session-broker", {
	operation: "logout",
});

/**
 * Whether this URL is a Descope flow continuation: a magic-link email lands
 * back on the app with `descope-login-flow` (and its one-time `t` token). Such
 * an arrival must mount the login flow immediately so the pending execution
 * verifies — any broker bounce first would strip the parameters and discard
 * the authentication.
 */
export function isDescopeFlowContinuation(href: string): boolean {
	try {
		return new URL(href).searchParams.has("descope-login-flow");
	} catch {
		return false;
	}
}

/**
 * Remove a stale broker failure — and any consumed magic-link continuation —
 * before starting or resuming authentication, so post-login returns and the
 * next emailed link never carry them forward.
 */
export function buildOsAuthReturnUrl(href: string): string {
	const destination = new URL(href);
	destination.searchParams.delete("error");
	if (destination.searchParams.has("descope-login-flow")) {
		destination.searchParams.delete("descope-login-flow");
		destination.searchParams.delete("t");
	}
	return destination.toString();
}

/**
 * Whether to bounce through the broker to get a fresh session.
 *
 * `renewalRequired` is the ONLY signal here, and it deliberately does not
 * consider `authenticated`. The broker emits renewal as a 401 carrying
 * `{ authenticated: false, renewalRequired: true }` (auth/session-broker.ts),
 * so gating on `authenticated` rejected the exact shape that asks for a resume:
 * the surface rendered its "Opening Tedix…" spinner on
 * `renewalRequired`, this predicate declined to resume, and the pre-expiry timer
 * also required `authenticated` — leaving a permanent spinner with no login and
 * no error for anyone who loaded a page inside the renewal window.
 *
 * `hasBrokerError` stays and is the loop-breaker: if we have already come back
 * FROM the broker carrying `?error`, bouncing again would spin.
 */
export function shouldResumeOsBroker(
	status: BrokerStatus,
	hasBrokerError: boolean,
): boolean {
	if (hasBrokerError) return false;
	return status.renewalRequired === true;
}

/**
 * Silent-resume guard: at most ONE unattended pass through the broker per tab
 * session. A user with a valid central Descope refresh cookie (server-set on a
 * previous login in this browser) but no host product session should not see a
 * login form — one navigation through `${brokerPrefix}/start` mints the session
 * with no interaction. When that pass cannot succeed, the broker lands the user
 * on a login surface, never back here unauthenticated without either the guard
 * set (sessionStorage) or a `?error` callback param — both of which render the
 * form. The guard, not politeness, is what makes a redirect loop impossible.
 */
export const OS_SILENT_RESUME_GUARD_KEY = "tedix-os-silent-resume-attempted";

/**
 * Whether an unauthenticated status should get one silent broker pass before
 * the login form renders. Renewal (`renewalRequired`) is deliberately excluded:
 * that shape already resumes through `shouldResumeOsBroker`.
 */
export function shouldAttemptSilentOsResume(
	status: BrokerStatus,
	hasBrokerError: boolean,
	alreadyAttempted: boolean,
): boolean {
	if (hasBrokerError || alreadyAttempted) return false;
	if (status.authenticated) return false;
	if (status.renewalRequired === true) return false;
	return true;
}
