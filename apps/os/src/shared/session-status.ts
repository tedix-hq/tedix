import { isRecord } from "@tedix/api-contract/utils/is-record";
import { resetChatImport } from "@/lib/chat-import-store";
import { useCallback, useEffect, useRef, useState } from "react";
import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import { useQuery } from "@tanstack/react-query";
import {
	OS_BROKER_RENEWAL_WINDOW_SECONDS,
	OS_BROKER_RENEW_PATH,
} from "@/auth/broker-session.shared";
import { refreshSharedCapnSession } from "@/lib/capn-session-hub";
import { reportOsIssue } from "@/lib/error-reporting/install";
import {
	type BrokerPrefix,
	type BrokerStatus,
	buildBrokerStartPath,
	buildOsAuthReturnUrl,
	isDescopeFlowContinuation,
	OS_SILENT_RESUME_GUARD_KEY,
	shouldResumeOsBroker,
} from "./session-broker-navigation";

export {
	type BrokerPrefix,
	type BrokerStatus,
	buildBrokerStartPath,
	buildOsAuthReturnUrl,
	isDescopeFlowContinuation,
	OS_LOGOUT_PATH,
	shouldAttemptSilentOsResume,
	shouldResumeOsBroker,
} from "./session-broker-navigation";

/**
 * Shared session-broker status plumbing for the OS. It owns nothing product- or
 * account-specific: it reads the server-owned broker status, decides when a
 * session must resume, and drives the resume/renewal navigation. Both the
 * product `SessionBoundary` and the account login surface build on top of it,
 * so it lives in `shared/` and imports neither zone.
 */

/**
 * Bound on the broker `/status` read. While `status` is null the boundary
 * renders a spinner with no error path, so an unresolved fetch would hold that
 * spinner forever with zero console output. A timeout exposes a retryable
 * verification failure rather than treating an unknown session as signed out.
 * 15s matches `OS_API_REQUEST_TIMEOUT_MS` for ordinary UI reads.
 */
const OS_BROKER_STATUS_TIMEOUT_MS = 15_000;
/** Short enough to renew inside the renewal window after a wake. */
const OS_BROKER_CLOCK_CHECK_MS = 15_000;

function isBrokerStatus(value: unknown): value is BrokerStatus {
	return isRecord(value) && typeof value.authenticated === "boolean";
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
			const value: unknown = await response.json();
			cause = "invalid-response";
			if (!isBrokerStatus(value)) {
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
		refetchOnReconnect: (query) =>
			query.state.status === "error" ? "always" : false,
	});
}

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
export function useOsBrokerSessionStatus(
	brokerPrefix: BrokerPrefix,
	silentResume = false,
): {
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
			// An import must not carry on into the other account.
			resetChatImport();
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
				silent: silentResume,
			}),
		);
	}, [brokerPrefix, silentResume]);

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

		const startRenewal = () => {
			stopWaiting();
			if (!product) {
				resumeThroughBroker();
				return;
			}
			// The product cookie and renewal correlation are shared across tabs.
			const pending = navigator.locks
				? navigator.locks.request("tedix-os-session-renewal", { signal }, renew)
				: renew();
			void pending.catch(() => {
				if (!signal.aborted) setFailedExpiry(expiresAt);
			});
		};
		const timer = window.setTimeout(
			startRenewal,
			Math.max(0, renewAt - Date.now()),
		);
		// The timeout stops counting while the computer sleeps and would then
		// fire long after the session ended, so also compare with the clock.
		const clockCheck = window.setInterval(() => {
			if (Date.now() >= renewAt) startRenewal();
		}, OS_BROKER_CLOCK_CHECK_MS);
		const stopWaiting = () => {
			window.clearTimeout(timer);
			window.clearInterval(clockCheck);
		};
		return () => {
			stopWaiting();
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
