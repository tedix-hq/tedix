import { WorkAttemptOutcomeSchema } from "@tedix/api-contract/schemas/work-attempts";
import type { Receipt, WorkAttempt } from "./lane-receipts";
import { localExecutors } from "./lane-routing";

export function hasSettledOutcome(receipt: Receipt): boolean {
	return (
		receipt.phase === "settled" &&
		receipt.admissionState !== "unknown" &&
		WorkAttemptOutcomeSchema.safeParse(receipt.outcome).success
	);
}
export function retainsInterruptedWork(receipt: Receipt): boolean {
	return (
		receipt.phase === "deferred" &&
		!!receipt.session &&
		!!receipt.repo &&
		(receipt.attemptId
			? receipt.admissionState === "admitted" &&
				(receipt.outcome === "expired" ||
					(receipt.outcome === "cancelled" && !!receipt.approvalWait) ||
					(receipt.outcome === "failed" &&
						(receipt.transportInterrupted === true ||
							// A run that ended incomplete (its push refused) keeps its
							// checkout and session for the retry.
							receipt.laneResult?.outcome === "incomplete")))
			: !!receipt.retainedAttemptId && receipt.admissionState !== "unknown")
	);
}
/** How long a failed run's checkout waits for the retry that reuses it. */
const RETRY_CHECKOUT_MS = 24 * 60 * 60_000;
const CANCELLED_PREPARATION_CHECKOUT_MS = 15 * 60_000;

function cancelledCheckoutPreparation(receipt: Receipt): boolean {
	return (
		receipt.phase === "deferred" &&
		receipt.outcome === "cancelled" &&
		receipt.admissionState === "not_sent" &&
		!!receipt.repo &&
		!!receipt.sourceRepo &&
		!receipt.attemptId &&
		!receipt.retainedAttemptId &&
		!receipt.t3Turn &&
		!receipt.pid
	);
}

export function hasRetryCheckout(receipt: Receipt): boolean {
	return (
		!receipt.repoFree &&
		(retryableCheckoutOutcome(receipt.outcome) ||
			!!receipt.retainedAttemptId ||
			cancelledCheckoutPreparation(receipt))
	);
}

export function awaitsRetry(receipt: Receipt): boolean {
	if (!hasRetryCheckout(receipt)) return false;
	if (cancelledCheckoutPreparation(receipt)) {
		// A replacement runner can reuse the prepared checkout for this
		// revision. Older receipts only recorded when preparation started.
		const since = receipt.retentionSettledAt ?? receipt.startedAt;
		return (
			since !== undefined &&
			Date.now() - since < CANCELLED_PREPARATION_CHECKOUT_MS
		);
	}
	return (
		receipt.retentionSettledAt !== undefined &&
		Date.now() - receipt.retentionSettledAt < RETRY_CHECKOUT_MS
	);
}
/** A resumed run needs time to renew its lease before the lease runs out. */
const RESTART_RESUME_MIN_LEASE_MS = 30_000;
/**
 * How long after it starts a runner renews the leases of runs a previous
 * runner left, until it takes each one up. A run it has not taken up by then
 * is left to the orphan sweep, so a run no runner can continue still expires.
 */
export const LEASE_BRIDGE_WINDOW_MS = 20 * 60_000;
/**
 * How long a finished run's lease is renewed while its retained settlement
 * waits for the next pass. Each retry replaces the bridge; this only bounds a
 * runner that stops retrying. Busy passes took over 20 minutes on 25 Dec 2026.
 */
export const SETTLEMENT_BRIDGE_WINDOW_MS = 60 * 60_000;

const SETTLEMENT_OUTCOMES = new Set<string>([
	"waiting_on_user",
	"succeeded",
	"landed_unverified",
	"failed",
	"rejected",
	"cancelled",
	"expired",
]);

export function isSettlementOutcome(
	outcome: string | undefined,
): outcome is string {
	return typeof outcome === "string" && SETTLEMENT_OUTCOMES.has(outcome);
}

/**
 * A run whose runner stopped mid-turn, with its Attempt still live and owned by
 * its native session: the next runner continues that session in place instead
 * of letting the lease run out and starting the Work again.
 */
export function resumableAfterRestart(
	row: Receipt,
	attempt: WorkAttempt,
): boolean {
	return (
		resumableReceipt(row) &&
		attempt.id === row.attemptId &&
		attempt.externalSessionKey === row.session &&
		!attemptEnded(attempt) &&
		!!attempt.expiresAt &&
		Date.parse(attempt.expiresAt) > Date.now() + RESTART_RESUME_MIN_LEASE_MS
	);
}
export function attemptEnded(
	attempt: Pick<
		WorkAttempt,
		"outcome" | "finishedAt" | "runtimeState" | "expiresAt"
	>,
): boolean {
	return (
		!!attempt.outcome ||
		!!attempt.finishedAt ||
		["finished", "failed", "expired", "cancelled"].includes(
			attempt.runtimeState,
		) ||
		(!!attempt.expiresAt && Date.parse(attempt.expiresAt) <= Date.now())
	);
}

export function receiptSessionExecutor(
	session: string | undefined,
): string | undefined {
	return session?.split(":", 1)[0];
}

/** A saved result still needs a lease for proof and settlement, never another turn. */
export function needsLeaseAfterRestart(row: Receipt): boolean {
	const executor = receiptSessionExecutor(row.session);
	return (
		(row.phase === "admitted" ||
			row.phase === "running" ||
			row.phase === "settling") &&
		row.admissionState === "admitted" &&
		!row.leaseRejected &&
		!row.t3Turn?.stopRequested &&
		// A run stopped while paused settles without heartbeats.
		!row.paused &&
		row.outcome !== "expired" &&
		!!row.repo &&
		!!row.executorKey &&
		(localExecutors as readonly string[]).includes(executor ?? "") &&
		!row.interrupted &&
		!row.approvalWait &&
		!row.pendingTurnEnd &&
		!row.completionPending &&
		!!row.attemptId
	);
}
function resumableReceipt(row: Receipt): boolean {
	return (
		needsLeaseAfterRestart(row) &&
		row.pendingCommitProof === undefined &&
		(row.phase !== "settling" || !isSettlementOutcome(row.outcome))
	);
}
/** Old unanswered receipts must not silently restart when their creation path is retired. */
export function hasRetiredQuestion(receipt: Receipt): boolean {
	return "runQuestion" in receipt && Boolean(receipt.runQuestion);
}

export function nativePreparationTimedOut(receipt: Receipt): boolean {
	return (
		!receipt.session &&
		!receipt.attemptId &&
		receipt.admissionState !== "unknown" &&
		receipt.admissionState !== "rejected" &&
		receipt.note === "TimeoutError: The operation timed out."
	);
}

export function retryableCheckoutOutcome(
	outcome: string | null | undefined,
): boolean {
	return (
		outcome === "failed" || outcome === "expired" || outcome === "rejected"
	);
}
