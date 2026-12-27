import { agentDirectory } from "./agent-traits";
import { basename, dirname } from "node:path";
import { toolAvailability } from "./scheduler-placement-routing";
import { reapLaneProcess } from "./lane-process-recovery";
import { type LocalExecutor } from "./lane-routing";
import {
	readOpenCodeTerminalEvidence,
	orphanStopNote,
} from "./lane-receipt-io";
import type { WorkAttempt, Receipt } from "./lane-receipts";
import {
	hasSettledOutcome,
	isSettlementOutcome,
	attemptEnded,
	resumableAfterRestart,
	receiptSessionExecutor,
} from "./lane-retry-state";
import { alive } from "./lane-processes";
import { releaseOwnRun } from "./own-runs";
import type { tickTakeoverHost } from "./runner-tick";

/**
 * Excludes tools a sibling runner found unavailable from idle takeover and
 * Auto, reads the retained receipts, and takes over or stops their runs:
 * expired leases, orphans, runs left by a restarted runner and dead
 * processes.
 */
export async function takeOverRetainedRuns(
	host: ReturnType<typeof tickTakeoverHost>,
) {
	// A sibling's failed native setup must also exclude idle takeover and Auto.
	const shared = toolAvailability(
		host.ownerEnv,
		Date.now(),
		{
			root:
				basename(dirname(host.directory)) === "dispatchers"
					? dirname(host.directory)
					: host.directory,
			single: basename(dirname(host.directory)) !== "dispatchers",
		},
		host.policy,
	);
	for (const tool of shared) {
		if (
			!tool.available &&
			(host.budgets[tool.executor]?.backoffUntil ?? 0) <= Date.now()
		)
			host.availability[tool.executor] = {
				available: false,
				transient: true,
				reason: tool.description,
			};
	}
	const diskHold = host.admission.diskHoldReason();
	if (diskHold) host.log("disk-low", undefined, diskHold);
	host.settlementChecked.clear();
	const { receipts: retained, blockers } = host.scanReceipts();
	host.attemptQuota.clear();
	const now = Date.now();
	host.offers.refreshCreditSpend(retained, now);
	const recent = now - 7 * 86_400_000;
	for (const row of retained) {
		const model = row.routing?.configuredModel;
		const executor = row.routing?.executor;
		const usage = row.subscriptionUsage;
		const price = row.pricing;
		const finishedAt = Date.parse(row.telemetry?.finishedAt ?? "");
		if (
			row.phase !== "settled" ||
			!row.attemptId ||
			!(finishedAt >= recent) ||
			typeof model !== "string" ||
			typeof executor !== "string" ||
			price?.basis !== "subscription_share" ||
			price.windowMinutes !== 7 * 24 * 60
		)
			continue;
		const measured = usage && usage.after - usage.before;
		const windowUsd =
			(price.monthlyPriceUsd * price.windowMinutes) / (30 * 24 * 60);
		const percent =
			row.subscriptionShareUsd !== undefined
				? (100 * row.subscriptionShareUsd) / windowUsd
				: measured;
		if (
			percent === undefined ||
			!Number.isFinite(percent) ||
			percent <= 0 ||
			percent > 100
		)
			continue;
		const key = JSON.stringify([executor, model]);
		const samples = host.attemptQuota.get(key) ?? [];
		samples.push({
			percent,
			window: usage?.window ?? price.window,
			resetAt: usage?.resetAt,
		});
		host.attemptQuota.set(key, samples);
	}
	const holdOrphan = (row: Receipt, error: unknown) => {
		const reason = String(error).slice(0, 300);
		blockers.set(row.itemId, reason);
		host.log("orphan-recovery-deferred", row.itemId, reason);
	};
	for (const row of retained) {
		if (row.liveCheckouts?.length) await host.watchLiveCheckouts(row);
		if (hasSettledOutcome(row)) continue;
		// The comment that hands the commits back can fail on a busy Mac.
		if (
			row.phase === "deferred" &&
			row.leaseRejected &&
			row.unpushedCommits?.length &&
			row.unpushedCommented !== JSON.stringify([row.repo, row.unpushedCommits])
		)
			await host.leases.handBackCommits(row);
		if (row.leaseRejected && row.phase !== "deferred") {
			// Its turn can outlive the stop and queue a push later.
			host.leases.withdrawPush(row);
			if (host.running.has(row.itemId) || host.preparing.has(row.itemId))
				continue;
			if (
				(row.t3Turn && !(await host.stopRetainedT3(row))) ||
				!(await host.stopForResume(row))
			) {
				holdOrphan(row, "Cannot confirm the expired run stopped");
				await host.leases.handBackCommits(row);
				continue;
			}
			await host.leases.releaseExpired(row);
			continue;
		}
		if (
			row.admissionState === "unknown" &&
			row.pid &&
			alive(row.pid) &&
			!row.attemptId &&
			row.session &&
			row.executorKey &&
			!host.running.has(row.itemId)
		) {
			await host.recoverOrphan(row).catch((error) => holdOrphan(row, error));
			continue;
		}
		const orphanKey = `orphan:${row.itemId}:${row.attemptId}`;
		if (
			row.phase !== "deferred" &&
			row.session &&
			row.attemptId &&
			(row.pid ||
				((row.t3Turn || row.nativeAgentTurn) &&
					!host.running.has(row.itemId)) ||
				(!host.running.has(row.itemId) &&
					!host.preparing.has(row.itemId) &&
					(row.phase === "admitted" ||
						(row.phase === "settling" &&
							!isSettlementOutcome(row.outcome))))) &&
			Date.now() >= (host.recheckAfter.get(orphanKey) ?? 0)
		) {
			// The run this receipt may still belong to, before any wait below.
			const listed = host.running.get(row.itemId);
			const history = await host
				.call<{
					data: WorkAttempt[];
					nextCursor: string | null;
				}>([
					"work",
					"attempts",
					row.itemId,
					"--input",
					JSON.stringify({ limit: 100 }),
				])
				.catch((error) => holdOrphan(row, error));
			if (!history || row.leaseRejected) continue;
			const attempt = history.data.find(
				(attempt) => attempt.id === row.attemptId,
			);
			const processDead = !row.pid || !alive(row.pid);
			if (
				row.pendingTurnEnd &&
				attempt?.externalSessionKey === row.session &&
				!attemptEnded(attempt) &&
				attempt.expiresAt &&
				Date.parse(attempt.expiresAt) > Date.now() &&
				processDead &&
				!host.running.has(row.itemId) &&
				!host.preparing.has(row.itemId)
			) {
				if (
					row.sessionRecovery !== "pending" &&
					Date.now() < row.pendingTurnEnd.retryAt
				) {
					if (Date.parse(attempt.expiresAt) - Date.now() < 5 * 60_000)
						await host.leases
							.renewRun(row)
							.catch((error) =>
								host.log(
									"turn-end-lease-renew-failed",
									row.itemId,
									String(error).slice(0, 300),
								),
							);
					if (row.leaseRejected) await host.leases.releaseExpired(row);
					continue;
				}
				if (!host.stopping) {
					host.recheckAfter.delete(orphanKey);
					host.recoverPendingTurnEnd(row, attempt);
				}
				continue;
			}
			if (
				attempt?.externalSessionKey === row.session &&
				!attemptEnded(attempt) &&
				attempt.expiresAt &&
				Date.parse(attempt.expiresAt) > Date.now() &&
				processDead &&
				!row.t3Turn &&
				!row.nativeAgentTurn &&
				!host.running.has(row.itemId) &&
				!host.preparing.has(row.itemId) &&
				!row.pendingTurnEnd &&
				(row.phase !== "settling" || !isSettlementOutcome(row.outcome)) &&
				row.pendingCommitProof === undefined &&
				!row.completionPending
			) {
				const evidence = readOpenCodeTerminalEvidence(row);
				if (
					evidence.kind === "terminal_result" ||
					evidence.kind === "terminal_error"
				) {
					host.recheckAfter.delete(orphanKey);
					await host.reconcileOpenCodeTerminalEvidence(row, evidence);
					host.releasedAttempts.set(row.attemptId, row);
					continue;
				}
			}
			// The runner that started this run stopped while it ran (the Tedix
			// app quit or restarted): no one collects its output or renews its
			// lease. Continue the same native session under the same Attempt.
			if (
				attempt &&
				resumableAfterRestart(row, attempt) &&
				!host.stopping &&
				!host.running.has(row.itemId) &&
				!host.preparing.has(row.itemId)
			) {
				const resumeExecutor = receiptSessionExecutor(
					row.session,
				) as LocalExecutor;
				if (host.availability[resumeExecutor]?.preflightFailed) {
					if (row.phase === "settling" && !isSettlementOutcome(row.outcome)) {
						row.phase = "admitted";
						host.save(host.path({ id: row.itemId, version: row.version }), row);
					}
					host.log(
						"restart-resume-paused",
						row.itemId,
						host.availability[resumeExecutor]?.reason ??
							"The executor preflight check failed",
					);
					continue;
				}
				if (await host.stopForResume(row)) {
					host.recheckAfter.delete(orphanKey);
					host.resumeAfterRestart(row, attempt);
					continue;
				}
			}
			if (
				attempt?.externalSessionKey === row.session &&
				!attemptEnded(attempt) &&
				attempt.expiresAt &&
				Date.parse(attempt.expiresAt) > Date.now() &&
				processDead &&
				!host.running.has(row.itemId) &&
				!host.preparing.has(row.itemId) &&
				!row.pendingTurnEnd &&
				// A run that ended and waits for its settlement, commit proof or
				// completion has no process by design; its own settlement follows.
				(row.phase !== "settling" || !isSettlementOutcome(row.outcome)) &&
				row.pendingCommitProof === undefined &&
				!row.completionPending
			) {
				if (row.t3Turn) {
					// A closed observer is not a stopped turn. In particular,
					// don't resume or settle over an unacknowledged interrupt.
					if (!(await host.stopRetainedT3(row, { attemptLive: true }))) {
						holdOrphan(row, "Waiting for the T3 turn to stop");
						continue;
					}
					host.leases.withdrawPush(row);
				}
				row.phase = "settling";
				row.outcome =
					row.t3Turn?.stopRequested && (row.held || row.approvalWait)
						? "cancelled"
						: "failed";
				row.note =
					row.note || "Recorded agent process is dead; local work retained";
				row.failure ??= {
					category: "runner_error",
					step: "process_recovery",
					source: "runner",
				};
				await host.recordUnpushedCommits(row);
				await host.settlement.settle(row);
				host.releasedAttempts.set(row.attemptId, row);
				continue;
			}
			// A live lease is read again when it runs out; a process that
			// cannot be verified stays as it is until the window passes.
			const leaseEnds =
				attempt && !attemptEnded(attempt) && attempt.expiresAt
					? Date.parse(attempt.expiresAt)
					: Number.NaN;
			host.holdRecheck(
				orphanKey,
				leaseEnds > Date.now() ? leaseEnds : undefined,
			);
			if (
				attempt?.externalSessionKey === row.session &&
				attemptEnded(attempt)
			) {
				if (row.t3Turn && !(await host.stopRetainedT3(row))) {
					const reason =
						"T3 run could not be confirmed stopped; retaining the checkout and Attempt receipt";
					blockers.set(row.itemId, reason);
					host.log("orphan-unverified", row.itemId, reason);
					await host.leases.handBackCommits(row);
					continue;
				}
				if (
					processDead ||
					(row.processIdentity &&
						(await reapLaneProcess(
							row.pid!,
							row.session,
							row.processIdentity,
							row.repo &&
								agentDirectory(receiptSessionExecutor(row.session)!, row.repo),
						)))
				) {
					if (!row.held && !row.t3Turn?.abandoned)
						row.note = orphanStopNote(row, attempt);
					host.recheckAfter.delete(orphanKey);
					await host.recoverOrphan(row, history);
					host.releasedAttempts.set(row.attemptId, row);
					releaseOwnRun(host.running, row.itemId, listed);
				} else {
					// Never stop a process we cannot prove is this run's, but say so:
					// a silent skip leaves an expired run alive with no trace.
					host.log(
						"orphan-unverified",
						row.itemId,
						row.processIdentity
							? `Process ${row.pid} no longer matches the identity recorded at launch; not stopped`
							: `No process identity was recorded for process ${row.pid} at launch; not stopped`,
					);
				}
			}
		}
	}
	return { retained, blockers, diskHold };
}
