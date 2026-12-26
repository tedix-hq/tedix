import { join } from "node:path";
import { alive } from "./lane-processes";
import type { Receipt } from "./lane-receipts";
import type { LaneRecoveryHost } from "./lane-recovery-host";
import {
	recoverOrphan,
	resolveUnknownAdmission,
} from "./lane-recovery-orphans";
import {
	recoverPendingTurnEnd,
	resumeAfterRestart,
	stopForResume,
	turnEndRetryDelayMs,
} from "./lane-recovery-restart";
import {
	reconcileOpenCodeTerminalEvidence,
	recoverUndeclaredResult,
} from "./lane-recovery-results";
import {
	archiveEndedRun,
	reconcileEarlierUsage,
	reconcileUsage,
	retrySettlement,
} from "./lane-recovery-settlement";

export function createLaneRecovery(host: LaneRecoveryHost) {
	async function reconcileRetained(
		row: Receipt,
		essentialOnly = false,
	): Promise<boolean> {
		if (host.running.has(row.itemId) || host.maintenance.has(row.itemId))
			return false;
		if (!essentialOnly && (await reconcileEarlierUsage(host, row))) return true;
		if (
			!essentialOnly &&
			(row.phase === "deferred" || row.phase === "settled") &&
			(row.outcome === "expired" ||
				(row.outcome === "failed" && !row.telemetry?.usage)) &&
			(await reconcileUsage(host, row))
		)
			return true;
		if (row.leaseRejected) return false;
		if (
			row.admissionState === "unknown" &&
			!row.attemptId &&
			row.session &&
			row.executorKey
		) {
			if (Date.now() < (row.recheckAt ?? 0)) return false;
			await resolveUnknownAdmission(host, row);
			return true;
		}

		if (!host.running.has(row.itemId) && (!row.pid || !alive(row.pid))) {
			if (["running", "admitted"].includes(row.phase) && row.attemptId) {
				await recoverOrphan(host, row);
				return true;
			}
		}

		if (
			(row.phase === "settling" ||
				(row.phase === "settled" && row.pendingCommitProof !== undefined) ||
				(row.phase === "failed" &&
					row.outcome === "succeeded" &&
					!!row.attemptId)) &&
			!host.running.has(row.itemId) &&
			!host.settlementChecked.has(
				host.path({ id: row.itemId, version: row.version }),
			) &&
			(!row.pid || !alive(row.pid)) &&
			Date.now() >= (row.recheckAt ?? 0)
		) {
			await retrySettlement(host, row);
			return true;
		}
		if (
			row.completionPending &&
			!host.running.has(row.itemId) &&
			Date.now() >= (row.completionRetryAt ?? 0)
		) {
			await host.settlement.complete(row);
			return true;
		}
		if (
			!essentialOnly &&
			row.pendingObservation &&
			!host.running.has(row.itemId) &&
			(row.reportRetries ?? 0) < 5 &&
			Date.now() >= (row.reportRetryAt ?? 0)
		) {
			row.reportRetries = (row.reportRetries ?? 0) + 1;
			row.reportRetryAt = Date.now() + 60_000;
			try {
				await host.queue(() =>
					host.deps.observe(row.pendingObservation!, host.options.scope),
				);
				delete row.pendingObservation;
			} catch (error) {
				host.log("telemetry-retained", row.itemId, String(error));
			}
			host.save(join(host.directory, `${row.itemId}-${row.version}.json`), row);
			return true;
		}
		return false;
	}

	return {
		stopForResume: stopForResume.bind(undefined, host),
		resumeAfterRestart: resumeAfterRestart.bind(undefined, host),
		turnEndRetryDelayMs: turnEndRetryDelayMs.bind(undefined, host),
		recoverPendingTurnEnd: recoverPendingTurnEnd.bind(undefined, host),
		archiveEndedRun: archiveEndedRun.bind(undefined, host),
		reconcileUsage: reconcileUsage.bind(undefined, host),
		reconcileOpenCodeTerminalEvidence: reconcileOpenCodeTerminalEvidence.bind(
			undefined,
			host,
		),
		resolveUnknownAdmission: resolveUnknownAdmission.bind(undefined, host),
		recoverOrphan: recoverOrphan.bind(undefined, host),
		retrySettlement: retrySettlement.bind(undefined, host),
		reconcileRetained,
		recoverUndeclaredResult: recoverUndeclaredResult.bind(undefined, host),
	};
}
