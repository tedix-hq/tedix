import type { ComputerEnvironment } from "./computer-environment-types";

export const record = (value: unknown): Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};

export function safeGitHubCredentialStatus(
	value: unknown,
): Record<string, unknown> | undefined {
	const credentials = record(value);
	if (typeof credentials.configured !== "boolean") return;
	const status = credentials.status;
	if (status !== "missing" && status !== "brokered") return;
	const result: Record<string, unknown> = {
		configured: credentials.configured,
		status,
	};
	const probe = record(credentials.probe);
	if (
		probe.status !== "valid" &&
		probe.status !== "invalid" &&
		probe.status !== "rate_limited" &&
		probe.status !== "forbidden" &&
		probe.status !== "unavailable"
	)
		return result;
	const safeProbe: Record<string, unknown> = { status: probe.status };
	if (typeof probe.httpStatus === "number")
		safeProbe.httpStatus = probe.httpStatus;
	const headers = record(probe.responseHeaders);
	const safeHeaders = Object.fromEntries(
		[
			"retry-after",
			"server",
			"x-github-request-id",
			"x-ratelimit-limit",
			"x-ratelimit-remaining",
			"x-ratelimit-reset",
		]
			.filter((name) => typeof headers[name] === "string")
			.map((name) => [name, headers[name]]),
	);
	if (Object.keys(safeHeaders).length) safeProbe.responseHeaders = safeHeaders;
	result.probe = safeProbe;
	return result;
}

/**
 * Where a round trip actually went.
 *
 * Every receipt this file hands the model carries one, on every path: starting
 * a command, detaching from it, collecting it later, and cancelling it. That
 * completeness is the point. The last attempt to optimize this layer measured
 * nothing, because the only instrumented paths were the three exec exits — a
 * command collected by `read_execution` an hour later was structurally
 * unmeasurable, and so was the cost of collecting it.
 *
 * `dispatchMs`, `waitMs` and `readMs` are measured HERE, by the Durable
 * Object, and `totalMs` is their sum rather than a separate clock, so the parts
 * always add up to the whole. `containerWaitedMs` is the only number the
 * CONTAINER measured, carried through unchanged; the gap between it and
 * `waitMs` is the transport, which is exactly the thing a DO-side clock alone
 * cannot separate.
 */
export interface ExecRoundTrip {
	/**
	 * The request that precedes the wait: on exec, entering the tool until the
	 * workstation acknowledges the started command; on a collection, the first
	 * status read or the cancel.
	 */
	dispatchMs: number;
	/**
	 * The waiting segment as the DO measures it: on exec, the single
	 * container-side wait; on a collection, the bounded idle plus its refresh
	 * read, and 0 when the first read was already terminal.
	 */
	waitMs: number;
	/** Turning the result into the receipt handed to the model. */
	readMs: number;
	/**
	 * What the container itself reports having waited, when it reports one. It
	 * is absent whenever no container answered — a request that hit the
	 * transport deadline never reached one, and the budget it echoes back is not
	 * a measurement of anything.
	 */
	containerWaitedMs?: number;
	/**
	 * What the workstation measured serving the dispatch, phase by phase, with
	 * its own `totalMs`. `dispatchMs - workstation.totalMs` is the transport —
	 * the one share a DO-side clock can never see on its own, and the reason
	 * "dispatch dominates" used to be where the investigation stopped.
	 */
	workstation?: Record<string, number>;
	/** dispatchMs + waitMs + readMs. */
	totalMs: number;
}

const workstationTimings = (value: unknown): Record<string, number> | null => {
	if (value === null || typeof value !== "object" || Array.isArray(value))
		return null;
	const timings: Record<string, number> = {};
	for (const [phase, ms] of Object.entries(value as Record<string, unknown>))
		if (typeof ms === "number" && Number.isFinite(ms)) timings[phase] = ms;
	return Object.keys(timings).length ? timings : null;
};

export const roundTrip = (segments: {
	dispatchMs: number;
	waitMs: number;
	readMs: number;
	containerWaitedMs?: unknown;
	workstation?: unknown;
}): ExecRoundTrip => {
	const workstation = workstationTimings(segments.workstation);
	return {
		dispatchMs: segments.dispatchMs,
		waitMs: segments.waitMs,
		readMs: segments.readMs,
		...(typeof segments.containerWaitedMs === "number"
			? { containerWaitedMs: segments.containerWaitedMs }
			: {}),
		...(workstation ? { workstation } : {}),
		totalMs: segments.dispatchMs + segments.waitMs + segments.readMs,
	};
};

/**
 * The receipt for a command that outlived the tool call. Any deadline on this
 * path is a WAIT bound: the command keeps running on the computer and its
 * completion comes back on its own as a wake. Never present it as a failure —
 * the model reads `ok: false` as a killed command and re-runs it.
 */
export function runningExecutionReceipt(
	executionId: string,
	detail: {
		startedAt?: unknown;
		observation?: "unavailable";
		roundTrip: ExecRoundTrip;
	},
): Record<string, unknown> {
	return {
		ok: true,
		status: "running",
		running: true,
		terminal: false,
		executionId,
		...(detail.observation ? { observation: detail.observation } : {}),
		roundTrip: detail.roundTrip,
		...(typeof detail.startedAt === "string"
			? { startedAt: detail.startedAt }
			: {}),
		hint: `the process keeps running on this computer and you will be woken once with its exit code and output when it finishes; do not poll read_execution({ executionId: "${executionId}" })`,
	};
}

/**
 * Lease states a body can never leave on its own. There is nothing left to wait
 * for, so a replacement is the only move.
 *
 * `blocked` is deliberately NOT here. It is not terminal in D1 and nothing ever
 * retried it — which is the strand this recovery path exists for — but it is
 * also the status every cold start reports, so it is classified by
 * `failedLeaseFromStatus` with the startup grace rather than on sight.
 */
export const DEAD_LEASE_STATUSES = new Set([
	"canceled",
	"expired",
	"failed",
	"released",
]);

/**
 * How long a body that has not yet reported readiness is waited for before its
 * `blocked` lease is read as a failure rather than a slow start.
 *
 * `blocked` alone proves nothing. apps/tedi derives the workstation status from
 * readiness dimensions — `workstationStatusForReadiness` returns `blocked` for
 * ANY body whose tools, secrets or repo are not ready yet, and
 * `leaseStatusFromWorkstationStatus` copies that onto the lease — so a
 * container that is merely still booting is indistinguishable, by status, from
 * one that is stuck forever. Replacing on `blocked` alone churns through
 * leases and fails the turn while the replaced bodies would have reached
 * active/ready by themselves.
 *
 * Six minutes is comfortably past the slowest bootstrap observed there, and it
 * does not weaken the strand fix: a lease stranded by an earlier turn is older
 * than this on the first status read of the next one.
 */
const LEASE_STARTUP_GRACE_MS = 6 * 60_000;

/**
 * How long this task has been waiting for the selected body to come up.
 *
 * A selection persisted before `openedAt` existed is by definition carried over
 * from an earlier turn — the stranded-lease shape — so it is eligible for
 * replacement immediately.
 */
export function leaseWaitedMs(environment: ComputerEnvironment): number {
	const startedAt = environment.revalidationStartedAt ?? environment.openedAt;
	return typeof startedAt === "number"
		? Date.now() - startedAt
		: Number.POSITIVE_INFINITY;
}

/**
 * Does this status prove the selected lease can no longer serve work?
 *
 * Reads the LEASE, and the workstation status only as a fallback. A dead lease
 * is a failure on sight; a `blocked` one is a failure only once the body proves
 * it is not coming up — either because apps/tedi reports a `setupError`, the one
 * field it sets only when the body itself refused to start, or because the
 * startup grace has run out.
 *
 * The body's `lastBootstrapError` is carried as a diagnostic and is
 * deliberately never the verdict: that string is the last readiness text the
 * body wrote, it persists long after the condition it described, and it is also
 * populated by an in-flight repo sync. Taking it at face value is what sent
 * operators to re-check a GitHub credential that was already correct.
 */
export function failedLeaseFromStatus(
	status: Record<string, unknown>,
	waitedMs: number,
): { leaseStatus: string; bodyError: string | null } | null {
	const bootstrap = record(status.bootstrap);
	const bodyError =
		typeof bootstrap.lastBootstrapError === "string"
			? bootstrap.lastBootstrapError
			: null;
	const leaseStatus = String(record(status.workstationLease).status ?? "");
	if (DEAD_LEASE_STATUSES.has(leaseStatus)) {
		return { bodyError, leaseStatus };
	}
	const workstationStatus = String(status.status ?? "");
	if (leaseStatus !== "blocked" && workstationStatus !== "blocked") return null;
	const setupError =
		typeof status.setupError === "string" && status.setupError
			? status.setupError
			: null;
	if (!setupError && waitedMs < LEASE_STARTUP_GRACE_MS) return null;
	return {
		bodyError: setupError ?? bodyError,
		leaseStatus: leaseStatus || workstationStatus,
	};
}

export interface ComputerEffect {
	scopeKey: string;
	executionId: string;
	environment: ComputerEnvironment;
	inputHash: string;
	/** Set once the terminal result is known, so reconciliation needs no read. */
	outcome?: ExecutionOutcome;
}

interface ExecutionOutcome {
	exitCode: number | null;
	canceled: boolean;
	timedOut: boolean;
}

export const executionOutcome = (
	result: Record<string, unknown>,
): ExecutionOutcome => ({
	exitCode: typeof result.exitCode === "number" ? result.exitCode : null,
	canceled: result.canceled === true,
	timedOut: result.timedOut === true,
});

export const computerEffectKey = (toolCallId: string) =>
	`computer-effect:${toolCallId}`;

export function isTransientAuthorityUnavailable(
	error: unknown,
	seen = new Set<unknown>(),
): boolean {
	if (!error || typeof error !== "object" || seen.has(error)) return false;
	seen.add(error);
	const candidate = error as {
		status?: unknown;
		code?: unknown;
		cause?: unknown;
	};
	if (candidate.status === 503 || candidate.code === "SERVICE_UNAVAILABLE") {
		return true;
	}
	return candidate.cause !== undefined
		? isTransientAuthorityUnavailable(candidate.cause, seen)
		: false;
}

export function workAuthorityUnavailableResult(
	environment?: ComputerEnvironment,
	executed?: false,
) {
	return {
		ok: false,
		ready: false,
		...(executed === false ? { executed: false } : {}),
		terminal: true,
		dependency: "work_authority_read",
		status: 503,
		retryable: true,
		...(environment ? { retainedLeaseId: environment.leaseId } : {}),
		error:
			"Work Attempt authority check remained unavailable (HTTP 503 SERVICE_UNAVAILABLE) after bounded retries.",
		instruction: environment
			? "Retain the existing acquisition and lease; no replacement was created and readiness is unconfirmed. Retry open_computer with the same arguments once database availability recovers, or stop with this terminal evidence if unavailability persists."
			: "No computer acquisition was started because Work Attempt authority could not be verified (HTTP 503). Retry open_computer with the same arguments once database availability recovers, or stop with this terminal evidence if unavailability persists.",
	};
}
