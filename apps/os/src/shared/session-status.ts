import { useCallback, useEffect, useRef, useState } from "react";
import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import { useQuery } from "@tanstack/react-query";
import {
	OS_BROKER_RENEWAL_WINDOW_SECONDS,
	OS_BROKER_RENEW_PATH,
} from "@/auth/broker-session.shared";
import { refreshSharedCapnSession } from "@/lib/capn-session-hub";
import type { OsIdentity } from "@/lib/os-identity-context";
import { reportOsIssue } from "@/lib/error-reporting/install";

/**
 * Shared session-broker status plumbing for the OS. It owns nothing product- or
 * account-specific: it reads the server-owned broker status, decides when a
 * session must resume, and drives the resume/renewal navigation. Both the
 * product `SessionBoundary` and the account login surface build on top of it,
 * so it lives in `shared/` and imports neither zone.
 */

/** Broker-driven sign-out for any authenticated OS host. */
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
		tenantId?: string;
	} = {},
): string {
	const params = new URLSearchParams();
	if (options.operation) params.set("operation", options.operation);
	if (options.tenantId) params.set("tenant_id", options.tenantId);
	if (options.redirectTo !== undefined) {
		params.set("redirect_to", options.redirectTo);
	}
	const query = params.toString();
	return `${brokerPrefix}/start${query ? `?${query}` : ""}`;
}

export const OS_LOGOUT_PATH = buildBrokerStartPath("/auth/session-broker", {
	operation: "logout",
});

export type BrokerPrefix = "/auth/session-broker" | "/cli/session-broker";

/**
 * Bound on the broker `/status` read. While `status` is null the boundary
 * renders a spinner with no error path, so an unresolved fetch would hold that
 * spinner forever with zero console output. A timeout exposes a retryable
 * verification failure rather than treating an unknown session as signed out.
 * 15s matches `OS_API_REQUEST_TIMEOUT_MS` for ordinary UI reads.
 */
const OS_BROKER_STATUS_TIMEOUT_MS = 15_000;

export interface BrokerStatus {
	authenticated: boolean;
	expiresAt?: number | null;
	renewalRequired?: boolean;
	subject?: string;
	user?: OsIdentity;
}

const brokerStatusQuery = createTanstackQueryUtils(
	async (brokerPrefix: BrokerPrefix): Promise<BrokerStatus> => {
		const startedAt = performance.now();
		const signal = AbortSignal.timeout(OS_BROKER_STATUS_TIMEOUT_MS);
		let cause = "network";
		try {
			const response = await fetch(`${brokerPrefix}/status`, {
				credentials: "include",
				headers: { Accept: "application/json" },
				signal,
			});
			if (!response.ok && response.status !== 401) {
				cause = `status-${response.status}`;
				throw new Error("Session verification unavailable");
			}
			const value = (await response.json()) as BrokerStatus;
			cause = "invalid-response";
			if (typeof value?.authenticated !== "boolean") {
				throw new Error("Invalid session status");
			}
			return value;
		} catch (error) {
			if (
				signal.aborted ||
				((error instanceof Error || error instanceof DOMException) &&
					(error.name === "AbortError" || error.name === "TimeoutError"))
			) {
				cause = "abort";
			} else if (error instanceof SyntaxError) {
				cause = "invalid-response";
			}
			const elapsedMs = Math.round(performance.now() - startedAt);
			reportOsIssue(
				"os.session-status",
				new Error(
					`Session check failed: cause=${cause} elapsedMs=${elapsedMs} broker=${brokerPrefix}`,
				),
			);
			throw error;
		}
	},
	{ path: ["session-broker", "status"] },
);

export function brokerStatusQueryOptions(brokerPrefix: BrokerPrefix) {
	return brokerStatusQuery.queryOptions({
		input: brokerPrefix,
		// Startup and the boundary share the retry. After it is exhausted,
		// mounting the boundary must not start another round.
		staleTime: Infinity,
		networkMode: "always",
		retry: brokerPrefix === "/auth/session-broker" ? 1 : false,
		retryDelay: 250,
		retryOnMount: false,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
	});
}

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

type SilentResumeGuardStorage = Pick<
	Storage,
	"getItem" | "removeItem" | "setItem"
>;

/** Storage can throw (privacy modes); an unreadable guard counts as attempted. */
export function hasAttemptedSilentOsResume(
	storage: SilentResumeGuardStorage,
): boolean {
	try {
		return storage.getItem(OS_SILENT_RESUME_GUARD_KEY) !== null;
	} catch {
		return true;
	}
}

export function markSilentOsResumeAttempted(
	storage: SilentResumeGuardStorage,
): void {
	try {
		storage.setItem(OS_SILENT_RESUME_GUARD_KEY, "1");
	} catch {
		// Unwritable storage: the ?error loop-breaker still prevents a loop.
	}
}

export function clearSilentOsResumeAttempt(
	storage: SilentResumeGuardStorage,
): void {
	try {
		storage.removeItem(OS_SILENT_RESUME_GUARD_KEY);
	} catch {
		// Nothing to clear when storage is unavailable.
	}
}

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

function loadRenewalFrame(signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const frame = document.createElement("iframe");
		const finish = () => {
			window.clearTimeout(timeout);
			signal.removeEventListener("abort", finish);
			frame.remove();
			resolve();
		};
		const timeout = window.setTimeout(finish, OS_BROKER_STATUS_TIMEOUT_MS);
		signal.addEventListener("abort", finish, { once: true });
		frame.hidden = true;
		frame.title = "Tedix session renewal";
		frame.setAttribute("sandbox", "allow-same-origin");
		frame.addEventListener("load", finish, { once: true });
		frame.src = OS_BROKER_RENEW_PATH;
		document.body.append(frame);
	});
}

/**
 * Fetch the broker session status, resume through the broker when required, and
 * pre-renew inside the server-owned window. Returns the raw status plus the
 * resume action and whether a redirect has already been kicked off, so the
 * caller renders the loading/login/authenticated states.
 */
export function useOsBrokerSessionStatus(brokerPrefix: BrokerPrefix): {
	status: BrokerStatus | null;
	unavailable: boolean;
	retryStatus: () => void;
	resumeThroughBroker: () => void;
	redirectStarted: boolean;
	preservedStatus: BrokerStatus | null;
	renewalFailed: boolean;
	accountChanged: boolean;
} {
	const query = useQuery(brokerStatusQueryOptions(brokerPrefix));
	const status = query.data ?? null;
	const unavailable = query.isError && !query.isFetching;
	const { refetch } = query;
	const retryStatus = useCallback(() => {
		void refetch({ cancelRefetch: false });
	}, [refetch]);
	const lastAuthenticated = useRef<BrokerStatus | null>(null);
	const product = brokerPrefix === "/auth/session-broker";
	const previous = product ? lastAuthenticated.current : null;
	const accountChanged = Boolean(
		previous?.subject && status?.subject && previous.subject !== status.subject,
	);
	const preservedStatus = status?.authenticated ? status : previous;
	const expiresAt = preservedStatus?.expiresAt;
	const [failedExpiry, setFailedExpiry] = useState<number | null>(null);
	const renewalFailed = Boolean(
		previous &&
		((failedExpiry !== null && failedExpiry === expiresAt) ||
			(!status?.authenticated && !query.isFetching)),
	);

	useEffect(() => {
		if (!product || !status?.authenticated) return;
		if (accountChanged) {
			window.location.reload();
			return;
		}
		const prior = lastAuthenticated.current;
		lastAuthenticated.current = status;
		if (prior?.expiresAt && status.expiresAt !== prior.expiresAt) {
			refreshSharedCapnSession();
		}
	}, [accountChanged, product, status]);

	useEffect(() => {
		if (!renewalFailed) return;
		window.addEventListener("focus", retryStatus);
		return () => window.removeEventListener("focus", retryStatus);
	}, [renewalFailed, retryStatus]);
	const redirectStarted = useRef(false);
	// A flow continuation suppresses the automatic broker bounce exactly like a
	// broker error: the login surface must mount first so the magic-link
	// execution can verify.
	const hasBrokerError =
		new URL(window.location.href).searchParams.has("error") ||
		isDescopeFlowContinuation(window.location.href);

	const resumeThroughBroker = useCallback(() => {
		if (redirectStarted.current) return;
		redirectStarted.current = true;
		const destination = new URL(buildOsAuthReturnUrl(window.location.href));
		window.location.replace(
			buildBrokerStartPath(brokerPrefix, {
				redirectTo: `${destination.pathname}${destination.search}`,
			}),
		);
	}, [brokerPrefix]);

	useEffect(() => {
		if (
			preservedStatus?.authenticated ||
			!status ||
			!shouldResumeOsBroker(status, hasBrokerError)
		)
			return;
		resumeThroughBroker();
	}, [hasBrokerError, preservedStatus, resumeThroughBroker, status]);

	useEffect(() => {
		if (!expiresAt || accountChanged) return;
		const renewAt = (expiresAt - OS_BROKER_RENEWAL_WINDOW_SECONDS) * 1000;
		const controller = new AbortController();
		const { signal } = controller;

		const renew = async () => {
			const checkStatus = async () => {
				const result = await refetch({ cancelRefetch: false });
				return result.isSuccess ? result.data : undefined;
			};
			const current = await checkStatus();
			if (signal.aborted || (current?.expiresAt ?? 0) > expiresAt) return;
			if (current?.authenticated) {
				await loadRenewalFrame(signal);
				if (signal.aborted) return;
				const updated = await checkStatus();
				if ((updated?.expiresAt ?? 0) > expiresAt) return;
			}
			if (!signal.aborted) setFailedExpiry(expiresAt);
		};

		const timer = window.setTimeout(
			() => {
				if (!product) {
					resumeThroughBroker();
					return;
				}
				// The product cookie and renewal correlation are shared across tabs.
				const pending = navigator.locks
					? navigator.locks.request(
							"tedix-os-session-renewal",
							{ signal },
							renew,
						)
					: renew();
				void pending.catch(() => {
					if (!signal.aborted) setFailedExpiry(expiresAt);
				});
			},
			Math.max(0, renewAt - Date.now()),
		);
		return () => {
			window.clearTimeout(timer);
			controller.abort();
		};
	}, [accountChanged, expiresAt, product, refetch, resumeThroughBroker]);

	return {
		status,
		unavailable,
		retryStatus,
		resumeThroughBroker,
		redirectStarted: redirectStarted.current,
		preservedStatus,
		renewalFailed,
		accountChanged,
	};
}
