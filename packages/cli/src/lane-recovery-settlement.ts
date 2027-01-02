import { recordDispatcherCompletion } from "./dispatcher-health-record";
import { leaseMayBeLive } from "./lane-dispatch-attempts";
import { readOpenCodeTerminalEvidence } from "./lane-receipt-io";
import { laneDeferralAt } from "./lane-receipt-schema";
import type { Receipt, WorkAttempt } from "./lane-receipts";
import type { LaneRecoveryHost } from "./lane-recovery-host";
import { resumeAfterRestart, stopForResume } from "./lane-recovery-restart";
import { reconcileOpenCodeTerminalEvidence } from "./lane-recovery-results";
import {
	attemptEnded,
	isSettlementOutcome,
	needsLeaseAfterRestart,
	receiptSessionExecutor,
	resumableAfterRestart,
} from "./lane-retry-state";
import type { LocalExecutor } from "./lane-routing";
import {
	canRecoverRunnerUsage,
	recoverRunnerUsage,
	usageRecoveryEnded,
} from "./runner-usage-recovery";

/** Tries once when due; the caller saves the receipt that holds the row. */
async function tryUsageRecovery(
	host: LaneRecoveryHost,
	row: NonNullable<Receipt["earlierUsage"]>[number],
) {
	const previous = row.usageRecovery;
	if (
		usageRecoveryEnded(row) ||
		(previous?.retryAt ?? 0) > Date.now() ||
		!canRecoverRunnerUsage(row)
	)
		return false;
	row.usageRecovery = {
		tries: (previous?.tries ?? 0) + 1,
		retryAt: Date.now() + 60_000,
	};
	try {
		row.usageRecovery.done = await recoverRunnerUsage(row, host.options.scope);
	} catch (error) {
		const message = String(error).slice(0, 300);
		// Only an Attempt that has not stopped yet can succeed on a retry.
		if (/\b(NOT_FOUND|PRECONDITION_FAILED|FORBIDDEN):/.test(message))
			row.usageRecovery.refused = message;
		host.log(
			row.usageRecovery.refused
				? "runner-usage-recovery-refused"
				: "runner-usage-recovery-deferred",
			row.itemId,
			message,
		);
	}
	return true;
}

export async function reconcileUsage(host: LaneRecoveryHost, row: Receipt) {
	if (!(await tryUsageRecovery(host, row))) return false;
	host.save(host.path({ id: row.itemId, version: row.version }), row);
	return true;
}

/** Counts the Attempts an earlier receipt of this Work left uncounted. */
export async function reconcileEarlierUsage(
	host: LaneRecoveryHost,
	row: Receipt,
) {
	let tried = false;
	for (const entry of row.earlierUsage ?? [])
		tried = (await tryUsageRecovery(host, entry)) || tried;
	if (!tried) return false;
	row.earlierUsage = row.earlierUsage?.filter(
		(entry) => !usageRecoveryEnded(entry),
	);
	host.save(host.path({ id: row.itemId, version: row.version }), row);
	return true;
}

export async function archiveEndedRun(
	host: LaneRecoveryHost,
	receipt: Receipt,
	attempt: WorkAttempt,
	ownRun = false,
) {
	host.leases.stopBridge(attempt.id);
	delete receipt.pendingCommitProof;
	delete receipt.pendingTurnEnd;
	delete receipt.sessionRecovery;
	if (
		!attempt.outcome ||
		attempt.outcome === "expired" ||
		(attempt.outcome === "failed" && receipt.outcome === "expired")
	) {
		receipt.leaseRejected = true;
		await host.leases.releaseExpired(receipt, ownRun);
		return;
	}
	// The canonical Attempt's outcome wins over the local claim, so a
	// contradicting receipt stops retrying settlement instead of looping.
	if (attempt.outcome === "failed") await reconcileUsage(host, receipt);
	const mismatched = attempt.outcome !== receipt.outcome;
	if (mismatched) receipt.outcome = attempt.outcome;

	receipt.phase =
		["failed", "expired"].includes(attempt.outcome) ||
		(attempt.outcome === "cancelled" && !receipt.laneResult && !receipt.held) ||
		(!mismatched &&
			(receipt.laneResult?.outcome === "deferred" ||
				receipt.laneResult?.outcome === "blocked"))
			? "deferred"
			: "settled";
	if (
		receipt.phase === "deferred" &&
		receipt.laneResult?.outcome === "deferred"
	)
		receipt.recheckAt = laneDeferralAt(receipt.laneResult);
	else delete receipt.recheckAt;
	if (receipt.outcome === "succeeded") receipt.completionPending ??= true;
	host.save(
		host.path({ id: receipt.itemId, version: receipt.version }),
		receipt,
	);
	host.log("settlement-reconciled", receipt.itemId, attempt.outcome);

	host.maintenance.scheduleCleanup(receipt, ownRun);
}

/** A failed fence read must not abort the pass; retry it with backoff. */
export async function retrySettlement(
	host: LaneRecoveryHost,
	receipt: Receipt,
) {
	try {
		if (receipt.leaseRejected) return;
		await recoverSettlement(host, receipt);
	} catch (error) {
		if (receipt.leaseRejected) {
			await host.leases.releaseExpired(receipt);
			return;
		}
		if (receipt.sessionRecovery === "pending") return;
		receipt.settlementCheckFailures =
			(receipt.settlementCheckFailures ?? 0) + 1;
		receipt.recheckAt =
			Date.now() +
			Math.min(2 * 60_000, 60_000 * 2 ** (receipt.settlementCheckFailures - 1));
		host.save(
			host.path({ id: receipt.itemId, version: receipt.version }),
			receipt,
		);
		host.log("settlement-check-deferred", receipt.itemId, String(error));
	} finally {
		if (receipt.attemptId && !needsLeaseAfterRestart(receipt))
			host.leases.stopBridge(receipt.attemptId);
	}
}

async function recoverSettlement(host: LaneRecoveryHost, receipt: Receipt) {
	if (receipt.phase === "failed") receipt.recheckAt = Date.now() + 15 * 60_000;
	const path = host.path({ id: receipt.itemId, version: receipt.version });
	// A Work that already ended has nothing left to settle; reconcile the
	// receipt once instead of retrying a write that can never land.
	const detail = await host.call<{
		workItem?: {
			id: string;
			disposition: string;
			completedAt?: string | null;
		};
	}>(["work", "get", receipt.itemId, "--input", '{"detail":"full"}']);
	const work = detail.workItem;
	if (
		work?.id === receipt.itemId &&
		["completed", "cancelled"].includes(work.disposition)
	) {
		receipt.phase = "settled";
		receipt.outcome ??= "expired";
		receipt.completionPending = false;
		// Closed Work cannot accept the proof left by an interrupted settlement.
		delete receipt.pendingCommitProof;
		if (work.disposition === "completed" && work.completedAt)
			recordDispatcherCompletion(
				host.directory,
				receipt.itemId,
				work.completedAt,
			);
		host.save(path, receipt);
		host.log(
			"settlement-stopped",
			receipt.itemId,
			`Work is ${work.disposition}; no settlement write attempted`,
		);
		host.maintenance.scheduleCleanup(receipt);
		return;
	}
	if (receipt.phase === "settled") {
		// Legacy receipts can be marked settled while still holding proof.
		// Only the confirmed closeout above can clear it.
		receipt.recheckAt = Date.now() + 15 * 60_000;
		host.save(path, receipt);
		return;
	}
	const history = await host.call<{
		data: WorkAttempt[];
		nextCursor: string | null;
	}>([
		"work",
		"attempts",
		receipt.itemId,
		"--input",
		JSON.stringify({ limit: 100 }),
	]);
	const attempt = history.data.find((row) => row.id === receipt.attemptId);
	const fenceLost =
		(!attempt && history.nextCursor === null) ||
		(!!attempt &&
			attempt.externalSessionKey !== receipt.session &&
			(!!attempt.outcome || !leaseMayBeLive(attempt)));
	if (fenceLost) {
		// The Attempt is absent from the complete ledger or already ended
		// under another session: the retained claim can never be fenced, so
		// release the revision for fresh admission like an elapsed lease.
		receipt.outcome = attempt?.outcome ?? "expired";
		receipt.phase = "deferred";
		delete receipt.recheckAt;
		await host.recordUnpushedCommits(receipt);
		host.save(path, receipt);
		host.log(
			"settlement-expired",
			receipt.itemId,
			"Canonical Attempt fence is gone; fresh admission required",
		);
		return;
	}
	if (!attempt || attempt.externalSessionKey !== receipt.session)
		throw new Error(
			"Retained settlement fence is unavailable; no write attempted",
		);
	if (attemptEnded(attempt)) {
		await archiveEndedRun(host, receipt, attempt);
		await host.settlement.complete(receipt, true);
	} else if (attempt.expiresAt && Date.parse(attempt.expiresAt) > Date.now()) {
		if (host.refusedBridges.has(attempt.id)) return;
		if (receipt.sessionRecovery === "pending") {
			if (
				!host.stopping &&
				!host.running.has(receipt.itemId) &&
				!host.preparing.has(receipt.itemId)
			)
				resumeAfterRestart(host, receipt, attempt);
			return;
		}
		if (!isSettlementOutcome(receipt.outcome)) {
			const evidence = readOpenCodeTerminalEvidence(receipt);
			if (
				evidence.kind === "terminal_result" ||
				evidence.kind === "terminal_error"
			) {
				await reconcileOpenCodeTerminalEvidence(host, receipt, evidence);
				host.maintenance.scheduleCleanup(receipt);
				return;
			}
			if (resumableAfterRestart(receipt, attempt) && !host.stopping) {
				const resumeExecutor = receiptSessionExecutor(receipt.session) as
					| LocalExecutor
					| undefined;
				if (
					resumeExecutor &&
					host.availability[resumeExecutor]?.preflightFailed
				) {
					receipt.phase = "admitted";
					delete receipt.outcome;
					host.save(path, receipt);
					host.log(
						"restart-resume-paused",
						receipt.itemId,
						host.availability[resumeExecutor]?.reason ??
							"The executor preflight check failed",
					);
					return;
				}
				if (
					!host.running.has(receipt.itemId) &&
					!host.preparing.has(receipt.itemId) &&
					(await stopForResume(host, receipt))
				) {
					receipt.phase = "admitted";
					delete receipt.outcome;
					host.save(path, receipt);
					resumeAfterRestart(host, receipt, attempt);
					return;
				}
			}
			receipt.outcome = "failed";
			receipt.failure ??= {
				category: "runner_error",
				step: "process_recovery",
				source: "runner",
			};
			receipt.note =
				receipt.note ||
				"Interrupted run had no terminal outcome; local work retained";
			await host.recordUnpushedCommits(receipt);
			host.save(path, receipt);
		}
		if (receipt.pendingCommitProof === undefined && !receipt.paused)
			await host.leases.renewRun(receipt);
		await host.settlement.settle(receipt);
		host.maintenance.scheduleCleanup(receipt);
	} else {
		receipt.recheckAt = Math.max(
			receipt.recheckAt ?? 0,
			Date.now() + 15 * 60_000,
		);
		host.save(path, receipt);
		host.log(
			"settlement-expired",
			receipt.itemId,
			"The exact Attempt is no longer live; no write attempted",
		);
	}
}
