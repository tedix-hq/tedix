import { leaseMayBeLive } from "./lane-dispatch-attempts";
import { recordDispatcherAdmission } from "./dispatcher-health-record";
import { alive } from "./lane-processes";
import { readOpenCodeTerminalEvidence } from "./lane-receipt-io";
import type { Receipt, WorkAttempt } from "./lane-receipts";
import type { LaneRecoveryHost } from "./lane-recovery-host";
import { resumeAfterRestart } from "./lane-recovery-restart";
import { reconcileOpenCodeTerminalEvidence } from "./lane-recovery-results";
import { archiveEndedRun, reconcileUsage } from "./lane-recovery-settlement";
import {
	attemptEnded,
	receiptSessionExecutor,
	resumableAfterRestart,
} from "./lane-retry-state";
import type { LocalExecutor } from "./lane-routing";

/**
 * A lost admission response leaves the receipt "unknown". Canonical
 * Attempts decide it: adopt this session's Attempt, or re-admit when none
 * exists. Admission itself re-checks history, so no second live Attempt.
 */
export async function resolveUnknownAdmission(
	host: LaneRecoveryHost,
	receipt: Receipt,
) {
	const path = host.path({ id: receipt.itemId, version: receipt.version });
	let history: { data: WorkAttempt[]; nextCursor: string | null };
	try {
		history = await host.proof.admissionHistory(receipt.itemId);
	} catch (error) {
		receipt.admissionCheckFailures = (receipt.admissionCheckFailures ?? 0) + 1;
		receipt.recheckAt =
			Date.now() +
			Math.min(15 * 60_000, 60_000 * 2 ** (receipt.admissionCheckFailures - 1));
		host.save(path, receipt);
		host.log("admission-check-deferred", receipt.itemId, String(error));
		return;
	}
	delete receipt.admissionCheckFailures;
	// The ledger is newest first. An earlier Attempt in the same native
	// thread is not evidence that the retry's admission reached the board.
	const earlier = receipt.retainedAttemptId
		? history.data.findIndex(
				(attempt) => attempt.id === receipt.retainedAttemptId,
			)
		: history.data.length;
	const candidates = history.data.slice(0, Math.max(0, earlier));
	if (
		candidates.some(
			(attempt) =>
				attempt.externalSessionKey === receipt.session &&
				attempt.metadata?.dispatchVersion === receipt.version,
		)
	) {
		await recoverOrphan(host, receipt, { ...history, data: candidates });
		return;
	}
	receipt.admissionState = "not_sent";
	delete receipt.recheckAt;
	host.save(path, receipt);
	host.log(
		"admission-not-recorded",
		receipt.itemId,
		"No canonical Attempt for this session; revision may be re-admitted",
	);
}

export async function recoverOrphan(
	host: LaneRecoveryHost,
	receipt: Receipt,
	known?: { data: WorkAttempt[]; nextCursor: string | null },
) {
	const history =
		known ??
		(await host.call<{
			data: WorkAttempt[];
			nextCursor: string | null;
		}>([
			"work",
			"attempts",
			receipt.itemId,
			"--input",
			JSON.stringify({ limit: 100 }),
		]));
	const attempt = history.data.find((row) =>
		receipt.attemptId
			? row.id === receipt.attemptId
			: row.externalSessionKey === receipt.session &&
				row.metadata?.dispatchVersion === receipt.version,
	);
	const foreign = !!attempt && attempt.externalSessionKey !== receipt.session;
	if (
		(!attempt && history.nextCursor !== null) ||
		(foreign && !attempt.outcome && leaseMayBeLive(attempt))
	) {
		host.log(
			"orphan-held",
			receipt.itemId,
			"Canonical Attempt fence unavailable",
		);
		return;
	}
	if (!attempt || foreign) {
		// The complete ledger has no Attempt for this receipt, or the Attempt
		// already terminated under another session. The orphan can never
		// write under that fence again, so release it for fresh admission
		// instead of holding the revision until someone deletes the receipt.
		receipt.phase = "deferred";
		delete receipt.recheckAt;
		receipt.outcome = attempt?.outcome ?? "expired";
		await host.recordUnpushedCommits(receipt);
		host.save(
			host.path({ id: receipt.itemId, version: receipt.version }),
			receipt,
		);
		host.log(
			"orphan-released",
			receipt.itemId,
			attempt
				? `Attempt ${attempt.id} ended ${attempt.outcome ?? "expired"} under another session`
				: "No canonical Attempt matches the retained receipt",
		);
		return;
	}
	if (!receipt.attemptId) {
		receipt.attemptId = attempt.id;
		recordDispatcherAdmission(host.directory, attempt.startedAt, {
			attemptId: attempt.id,
			workItemId: receipt.itemId,
		});
		delete receipt.retainedAttemptId;
		receipt.admissionState = "admitted";
		receipt.phase = "admitted";
		host.save(
			host.path({ id: receipt.itemId, version: receipt.version }),
			receipt,
		);
	}
	if (!attemptEnded(attempt)) {
		if (!attempt.expiresAt || !(Date.parse(attempt.expiresAt) > Date.now()))
			return;
		if ((receipt.pid && alive(receipt.pid)) || !receipt.executorKey) return;
		const evidence = readOpenCodeTerminalEvidence(receipt);
		if (
			evidence.kind === "terminal_result" ||
			evidence.kind === "terminal_error"
		) {
			await reconcileOpenCodeTerminalEvidence(host, receipt, evidence);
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
				!host.preparing.has(receipt.itemId)
			) {
				resumeAfterRestart(host, receipt, attempt);
				return;
			}
		}
		const note = `Attempt recovered without an agent process; retry after failed or interrupted start. ${receipt.note ?? ""}`;
		receipt.phase = "settling";
		receipt.outcome = "failed";
		receipt.note = note;
		receipt.failure ??= {
			category: "runner_error",
			step: "process_recovery",
			source: "runner",
		};
		await host.recordUnpushedCommits(receipt);
		await host.settlement.settle(receipt);
		await reconcileUsage(host, receipt);
		return;
	}
	await archiveEndedRun(host, receipt, attempt);
	await host.settlement.complete(receipt, true);
}
