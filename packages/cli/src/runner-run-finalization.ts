import { closeAcpLaneState } from "./acp-lane-session";
import { AgentUnavailable } from "./agent-unavailable";
import { CliReadError } from "./hooks/cli-json-read";
import { admissionRetryAt, notBeforeRetryAt } from "./lane-deferrals";
import { checkoutProgress } from "./lane-git";
import {
	RestartResumeFallback,
	RestartSessionLost,
	runnerFailure,
	MAX_CONNECTION_WAITS,
} from "./lane-receipt-schema";
import { attemptEnded, isSettlementOutcome } from "./lane-retry-state";
import {
	LocalExecutorCapacityError,
	LocalExecutorPreflightError,
} from "./lane-routing";
import {
	AgentStopUnconfirmedError,
	AgentTurnUnconfirmedError,
} from "./lane-session";
import { transientReadFailure } from "./read-retry";
import {
	RunnerStoppingError,
	WorkRevisedDuringPreparationError,
} from "./runner-admission";
import { RunnerIdentityApprovalError } from "./runner-identity-approval-error";
import { leaseWritesStopped } from "./runner-leases";
import { failOver } from "./runner-reassignment";
import type { PreparedRunInput, PreparedRunState } from "./runner-run";
import type { WorkRunner } from "./work-runner";

export async function handleRunFailure(
	runner: WorkRunner,
	laneState: PreparedRunState,
	{
		candidate,
		path,
		receipt,
		previous,
		adopt,
		adopted,
		savedResult,
	}: PreparedRunInput,
	error: unknown,
) {
	if (laneState.restoringSession) {
		receipt.note = ("Session recovery interrupted: " + String(error)).slice(
			0,
			1800,
		);
		runner.log("restart-resume-fallback", candidate.id, receipt.note);
		// Only the original executor can settle. A missing credential may
		// also prevent this last write. Never retry under another identity.
		if (
			!receipt.leaseRejected &&
			receipt.sessionRecovery === "attempted" &&
			receipt.executorKey === adopted?.executorKey &&
			!attemptEnded(adopt!)
		) {
			receipt.phase = "settling";
			receipt.interrupted = true;
			receipt.outcome = "expired";
			delete receipt.pendingCommitProof;
			delete receipt.laneResult;
			await runner.settlement
				.settle(receipt)
				.catch((failure) =>
					runner.log(
						"interruption-settlement-failed",
						candidate.id,
						String(failure),
					),
				);
		}
		runner.leases.rejectLease(receipt);
		return;
	}
	if (error instanceof RestartSessionLost && laneState.admitted) {
		// Ends as interrupted, so the next Attempt can reuse this checkout.
		receipt.interrupted = true;
		receipt.outcome = "expired";
		const progress = receipt.repo
			? await checkoutProgress(receipt.repo, receipt.baseCommit)
			: "";
		receipt.note = [
			error.message + ".",
			`Checkout: ${receipt.repo}.`,
			progress,
			"Read this Work's latest progress comments before continuing.",
		]
			.filter(Boolean)
			.join(" ")
			.slice(0, 1800);
		runner.log("restart-session-lost", candidate.id, receipt.note);
		return;
	}
	if (error instanceof RunnerStoppingError && laneState.admitted) {
		// Leave the live fence and checkout for the replacement runner.
		laneState.preflightPaused = true;
		runner.log(
			"restart-handoff",
			candidate.id,
			`Retained Attempt ${receipt.attemptId}`,
		);
		return;
	}
	if (error instanceof RunnerIdentityApprovalError) {
		receipt.note = error.message;
		await failOver(runner, candidate, error);
		return;
	}
	if (error instanceof CliReadError && error.code === "WORK_WRITE_CLIENT_BUG") {
		laneState.preflightPaused = true;
		receipt.note = error.message;
		runner.log("work-write-client-bug", candidate.id, error.message);
		return;
	}
	if (
		error instanceof AgentTurnUnconfirmedError &&
		(laneState.admitted || !laneState.admissionSent)
	) {
		laneState.preflightPaused = true;
		receipt.note = receipt.held ? "Stopped by a person" : error.message;
		runner.log("t3-turn-unconfirmed", candidate.id, error.message);
		if (laneState.admitted && receipt.t3Turn) {
			if (error instanceof AgentStopUnconfirmedError)
				receipt.t3Turn.stopRequested = true;
			runner.save(path, receipt);
		}
		return;
	}
	if (error instanceof LocalExecutorPreflightError) {
		laneState.preflightPaused = true;
		runner.logSkipped(candidate, error.message);
		if (adopted) {
			receipt.phase = "admitted";
			delete receipt.outcome;
			receipt.note = String(error).slice(0, 1800);
			runner.log("restart-resume-paused", candidate.id, receipt.note);
		}
		return;
	}
	// A run left by an earlier runner keeps its Attempt and session through a
	// passing fault: the turn has not started, so a later pass resumes it.
	const faults = (adopted?.resumeFault?.count ?? 0) + 1;
	if (
		adopted &&
		!savedResult &&
		laneState.failureStep === "preparation" &&
		faults <= MAX_CONNECTION_WAITS &&
		transientReadFailure(error)
	) {
		laneState.preflightPaused = true;
		Object.assign(receipt, adopted, {
			machineReservation: receipt.machineReservation,
			// Short enough that the Attempt lease outlives the wait.
			resumeFault: {
				count: faults,
				retryAt:
					Date.now() +
					Math.min(60_000, runner.recovery.turnEndRetryDelayMs(faults)),
			},
		});
		runner.log(
			"restart-resume-paused",
			candidate.id,
			`Attempt ${receipt.attemptId} resumes later (fault ${faults}/${MAX_CONNECTION_WAITS}): ${String(error).slice(0, 600)}`,
		);
		return;
	}
	receipt.failure = runnerFailure(
		error,
		laneState.failureStep,
		typeof receipt.routing?.configuredModel === "string"
			? receipt.routing.configuredModel
			: undefined,
	);
	receipt.outcome = receipt.interrupted
		? "expired"
		: error instanceof WorkRevisedDuringPreparationError ||
			  error instanceof RunnerStoppingError
			? "cancelled"
			: "failed";
	if (
		!laneState.admitted &&
		laneState.admissionSent &&
		receipt.admissionState === "unknown" &&
		error instanceof CliReadError &&
		([400, 401, 403, 409, 422, 429].includes(error.status ?? 0) ||
			[
				"BAD_REQUEST",
				"UNAUTHORIZED",
				"FORBIDDEN",
				"CONFLICT",
				"EXTERNAL_AGENT_IDENTITY_REQUIRED",
			].includes(error.code ?? ""))
	)
		receipt.admissionState = "rejected";
	receipt.note =
		(receipt.failure.category === "session_store_unavailable" &&
			receipt.failure.detail) ||
		String(error).slice(0, 1800);
	const unavailableWait =
		!laneState.admitted &&
		!laneState.admissionSent &&
		(laneState.agentUnavailableUntil ?? 0) > Date.now();
	const admissionRefusal =
		(laneState.admissionSent && /\bNOT_ELIGIBLE\b/.test(String(error))) ||
		(error instanceof Error &&
			/^(Admission not ready:|Complete Attempt history is unavailable)/.test(
				error.message,
			));
	if (
		!laneState.admitted &&
		!laneState.admissionSent &&
		!admissionRefusal &&
		!(receipt.routing?.tier && error instanceof LocalExecutorCapacityError) &&
		!(error instanceof WorkRevisedDuringPreparationError) &&
		!(error instanceof RunnerStoppingError) &&
		// A busy agent already paused its lane after its own retries; the
		// Work is not broken, so it is not backed off on top of that.
		!(error instanceof AgentUnavailable)
	) {
		const sameFailure = previous?.preparationFailure?.message === receipt.note;
		if (unavailableWait) {
			// The lane's one logged wait covers this Work: it is retried
			// when the pause ends and gains no backoff of its own.
			receipt.preparationFailure = {
				message: receipt.note,
				count: sameFailure ? previous!.preparationFailure!.count : 1,
				retryAt: laneState.agentUnavailableUntil!,
			};
		} else {
			const count = sameFailure ? previous!.preparationFailure!.count + 1 : 1;
			receipt.preparationFailure = {
				message: receipt.note,
				count,
				retryAt:
					Date.now() +
					Math.min(60 * 60_000, 60_000 * 2 ** Math.min(count - 1, 6)),
			};
			runner.log(
				"preparation-deferred",
				candidate.id,
				`Preparation failed ${count} time(s) the same way; retry after ${new Date(receipt.preparationFailure.retryAt).toISOString()}: ${receipt.note}`,
			);
		}
	}
	if (!laneState.admitted && admissionRefusal) {
		receipt.admissionRefusals = (previous?.admissionRefusals ?? 0) + 1;
		const backoff = admissionRetryAt(receipt.admissionRefusals);
		receipt.admissionRetryAt = receipt.notBeforeDeferred
			? notBeforeRetryAt(receipt.note ?? "", backoff)
			: backoff;
	}
	if (
		!laneState.admitted &&
		!receipt.notBeforeDeferred &&
		!(error instanceof WorkRevisedDuringPreparationError) &&
		!(error instanceof RunnerStoppingError) &&
		!(error instanceof RestartResumeFallback)
	)
		runner.events.admissionErrors.set(
			candidate.id,
			receipt.note ?? String(error),
		);
	if (unavailableWait) return;
	runner.log(
		error instanceof WorkRevisedDuringPreparationError ||
			error instanceof RunnerStoppingError
			? "superseded"
			: error instanceof RestartResumeFallback
				? "restart-resume-fallback"
				: receipt.notBeforeDeferred
					? "not-before-deferred"
					: "skipped-or-failed",
		candidate.id,
		receipt.note,
	);
}

/** Returns true on paths that returned directly from prepareAndRun's finally block. */
export async function finalizeRun(
	runner: WorkRunner,
	laneState: PreparedRunState,
	{ candidate, path, receipt, savedResult, interrupted }: PreparedRunInput,
): Promise<boolean> {
	// An install left behind would write into a checkout nobody holds any more.
	await laneState.dependencies?.catch(() => {});
	laneState.providerRequests?.close("attempt_ended");
	laneState.ownKeyRelay?.close();
	await laneState.nativeAgent?.close();
	await closeAcpLaneState(laneState.acp);
	laneState.adoptedLease?.();
	laneState.childFinished = true;
	runner.finishPreparation(candidate.id);
	laneState.lease?.update({ spawned: false });
	if (laneState.killTimer) clearTimeout(laneState.killTimer);
	if (laneState.stepTimer) clearInterval(laneState.stepTimer);
	if (laneState.stopKillTimer) clearTimeout(laneState.stopKillTimer);
	if (receipt.attemptId && runner.releasedAttempts.has(receipt.attemptId)) {
		laneState.lease?.stop();
		return true;
	}
	const stop =
		laneState.lease?.stop ??
		(laneState.admitted && !receipt.interrupted
			? runner.leases.keepLease(receipt)
			: undefined);
	try {
		if (
			laneState.admitted &&
			laneState.stepLog &&
			!leaseWritesStopped(receipt) &&
			!laneState.preflightPaused &&
			!laneState.turnEndDeferred
		) {
			laneState.stepLog.add("finished", `Agent run ended: ${receipt.outcome}`);
			// The turn-end message check is complete. A best-effort progress
			// write must never hold the terminal receipt or its settlement.
			void laneState.stepLog
				.finish()
				.catch((error) =>
					runner.log(
						"run-steps-failed",
						candidate.id,
						String(error).slice(0, 400),
					),
				);
		}
		await laneState.recordingCommits;
		if (laneState.admitted && !laneState.turnEndDeferred)
			await runner.recordUnpushedCommits(receipt);
	} finally {
		stop?.();
	}
	if (receipt.leaseRejected) {
		await runner.leases.releaseExpired(receipt, true);
		return true;
	}
	if (laneState.admitted && receipt.sessionRecovery === "pending") {
		if (!savedResult) {
			receipt.phase = "admitted";
			delete receipt.outcome;
			delete receipt.interrupted;
			delete receipt.pendingCommitProof;
		}
		runner.save(path, receipt);
		return true;
	}
	if (
		laneState.admitted &&
		!laneState.preflightPaused &&
		!laneState.turnEndDeferred
	) {
		if (!isSettlementOutcome(receipt.outcome)) {
			receipt.outcome = receipt.interrupted ? "expired" : "failed";
			receipt.failure ??= {
				category: "runner_error",
				step: laneState.failureStep,
				source: "runner",
			};
			receipt.note =
				receipt.note ||
				"Run ended without a terminal outcome; local work retained";
		}
		receipt.phase = "settling";
		// The same atomic receipt save now carries the terminal outcome.
		if (receipt.nativeAgentTurn?.terminal) delete receipt.nativeAgentTurn;
		runner.save(path, receipt);
		await runner.settlement.settle(receipt);
	} else if (
		laneState.admitted &&
		(laneState.preflightPaused || laneState.turnEndDeferred)
	) {
		// Preserve the admitted Attempt without entering settling or
		// invoking settlement without an outcome.
		receipt.phase = "admitted";
		delete receipt.outcome;
		if (laneState.turnEndDeferred) {
			// Resume needs the live-attempt receipt shape: no pending
			// proof and no terminal outcome.
			delete receipt.pendingCommitProof;
			delete receipt.failure;
		}
		runner.save(path, receipt);
	} else if (
		receipt.phase !== "settled" &&
		(!laneState.preflightPaused || receipt.session)
	) {
		receipt.phase = "deferred";
		if (!laneState.admissionSent && interrupted) {
			// Keep correlation only; a fresh admission still owns the next lease and PID.
			Object.assign(receipt, {
				repo: interrupted.repo,
				sourceRepo: interrupted.sourceRepo,
				baseCommit: interrupted.baseCommit,
				session: interrupted.session,
				// Without it the next try would reuse the checkout unchecked.
				t3Turn: interrupted.t3Turn,
				executorKey: interrupted.executorKey,
				attemptId: interrupted.attemptId,
				retainedAttemptId: interrupted.retainedAttemptId,
				admissionState: interrupted.admissionState,
				processIdentity: interrupted.processIdentity,
				outcome: interrupted.outcome,
				transportInterrupted: interrupted.transportInterrupted,
				laneResult: interrupted.laneResult,
			});
		}
	}
	if (receipt.admissionState === "unknown" && !runner.stopping) {
		try {
			await runner.recovery.resolveUnknownAdmission(receipt);
		} catch (error) {
			// Retain the recovered fence so the next pass retries settlement.
			runner.log("admission-recovery-deferred", receipt.itemId, String(error));
		}
	}
	// A pre-flight pause before preparation has no receipt to update.
	if (!laneState.preflightPaused || receipt.session) runner.save(path, receipt);
	if (!laneState.preflightPaused && !laneState.turnEndDeferred)
		runner.maintenance.scheduleCleanup(receipt, true);
	return false;
}
