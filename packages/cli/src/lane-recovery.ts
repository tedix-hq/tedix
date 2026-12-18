import { sessionStatementFailure } from "./agent-failure";
import { admittedLaneFence } from "./lane-result-proof";
import { LocalExecutorSchema } from "@tedix/api-contract/schemas/local-executor";
import { type WorkItemComment } from "@tedix/api-contract/schemas/work-item-comments";
import { activityOutcomeText } from "@tedix/api-contract/utils/activity-feed-text";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import * as z from "zod";
import { LaneOutcomeReadError, validateCheckResult } from "./lane-result";
import {
	formatLaneResultValidationError,
	parseLaneResult,
} from "./lane-result-parse";
import {
	reconcileLaneResultFence,
	LaneResultWorkMismatchError,
} from "./lane-wait";
import type { LaneResult, LaneResultDeclaration } from "./lane-result-schema";
import { join } from "node:path";
import {
	openCodeProviderFailureNote,
	type LocalExecutor,
} from "./lane-routing";
import { reapLaneProcess } from "./lane-process-recovery";
import { recordDispatcherCompletion } from "./dispatcher-health-record";
import {
	type OpenCodeTerminalEvidence,
	readOpenCodeTerminalEvidence,
} from "./lane-receipt-io";
import {
	MAX_TURN_END_READ_RETRIES,
	laneDeferralAt,
	runnerFailure,
} from "./lane-receipt-schema";
import {
	type WorkAttempt,
	type Receipt,
	undeclaredResultClaimsScopeDone,
} from "./lane-receipts";
import {
	isSettlementOutcome,
	attemptEnded,
	resumableAfterRestart,
	receiptSessionExecutor,
	needsLeaseAfterRestart,
} from "./lane-retry-state";
import { type DispatchItem, leaseMayBeLive } from "./lane-dispatch-skips";
import { requestedRun } from "./lane-dispatch-calls";
import { alive } from "./lane-processes";
import {
	canRecoverRunnerUsage,
	recoverRunnerUsage,
} from "./runner-usage-recovery";
import type { WorkRunner } from "./work-runner";

export function createLaneRecovery(
	host: ReturnType<WorkRunner["recoveryHost"]>,
) {
	/**
	 * True once the process recorded for a run left by a stopped runner is gone.
	 * A process still running is stopped only when its launch identity matches:
	 * its output has no reader, and the resumed session continues its work.
	 */
	async function stopForResume(row: Receipt): Promise<boolean> {
		if (!row.pid || !alive(row.pid)) return true;
		if (
			!row.processIdentity ||
			!(await reapLaneProcess(
				row.pid,
				row.session!,
				row.processIdentity,
				row.repo,
			))
		)
			return false;
		const pid = row.pid;
		for (let waited = 0; waited < 10_000 && alive(pid); waited += 250)
			await new Promise((done) => setTimeout(done, 250));
		if (alive(pid))
			try {
				process.kill(-pid, "SIGKILL");
			} catch {}
		if (alive(pid)) {
			host.log(
				"restart-resume-stop-failed",
				row.itemId,
				`Process ${pid} left by the previous runner is still alive after the SIGKILL attempt`,
			);
			return false;
		}
		host.log(
			"restart-resume-stopped",
			row.itemId,
			`Stopped process ${pid} left by the previous runner; its session ${row.session} continues under Attempt ${row.attemptId}`,
		);
		return true;
	}

	function resumeAfterRestart(row: Receipt, attempt: WorkAttempt) {
		// An executor still in backoff — for example after a provider sign-in
		// rejection — is not resumed yet; the receipt stays admitted and a
		// later pass tries again.
		const resumeExecutor = receiptSessionExecutor(row.session) as
			| LocalExecutor
			| undefined;
		const backoffUntil = resumeExecutor
			? (host.budgets[resumeExecutor]?.backoffUntil ?? 0)
			: 0;
		if (backoffUntil > Date.now()) {
			host.log(
				"restart-resume-paused",
				row.itemId,
				`${resumeExecutor} is in backoff until ${new Date(backoffUntil).toISOString()}`,
			);
			return;
		}
		const model =
			typeof row.routing?.configuredModel === "string"
				? row.routing.configuredModel
				: row.model;
		const routePaused = () => {
			const reason =
				resumeExecutor &&
				host.offers.routeBackoff({ id: row.itemId }, resumeExecutor, model);
			if (!reason) return false;
			host.log("restart-resume-paused", row.itemId, reason);
			return true;
		};
		if (routePaused()) return;
		const task = host
			.call<{ workItem?: DispatchItem }>([
				"work",
				"get",
				row.itemId,
				"--input",
				'{"detail":"full"}',
			])
			.then(({ workItem }) => {
				if (!workItem) throw new Error("Work read returned no item");
				if (workItem.version !== row.version) {
					host.log(
						"restart-resume-fallback",
						row.itemId,
						`The Work changed to revision ${workItem.version} while revision ${row.version} ran; Attempt ${row.attemptId} is not continued and the new revision starts again`,
					);
					return;
				}
				if (routePaused()) return;
				host.log(
					"restart-resume",
					row.itemId,
					`Continuing ${row.session}${model ? ` on ${model}` : ""} under Attempt ${row.attemptId} in ${row.repo} after the runner restarted`,
				);
				// Resumes skip the start queue: they are work in progress, not new Work.
				return requestedRun.run({ direct: true }, () =>
					host.admission.execute(workItem, row, attempt),
				);
			})
			.catch((error) =>
				host.log("restart-resume-failed", row.itemId, String(error)),
			)
			.finally(() => {
				if (host.running.get(row.itemId) === task)
					host.running.delete(row.itemId);
			});
		host.running.set(row.itemId, task);
	}

	function turnEndRetryDelayMs(retry: number): number {
		return host.deps.turnEndRetryMs
			? host.deps.turnEndRetryMs(retry)
			: Math.min(5 * 60_000, 15_000 * 2 ** Math.min(retry - 1, 5));
	}

	function recoverPendingTurnEnd(row: Receipt, attempt: WorkAttempt) {
		host.log(
			"turn-end-read-recovery",
			row.itemId,
			`Retrying turn-end follow-up read for ${row.session} under Attempt ${row.attemptId} (retry ${row.pendingTurnEnd?.retries ?? 1}/${MAX_TURN_END_READ_RETRIES})`,
		);
		const task = host
			.call<{ workItem?: DispatchItem }>([
				"work",
				"get",
				row.itemId,
				"--input",
				'{"detail":"full"}',
			])
			.then(({ workItem }) => {
				if (!workItem) throw new Error("Work read returned no item");
				if (workItem.version !== row.version) {
					host.log(
						"turn-end-read-recovery-aborted",
						row.itemId,
						`The Work changed to revision ${workItem.version} while revision ${row.version} ran; Attempt ${row.attemptId} is not continued`,
					);
					return;
				}
				return requestedRun.run({ direct: true }, () =>
					host.admission.execute(workItem, row, attempt),
				);
			})
			.catch((error) =>
				host.log("turn-end-read-recovery-failed", row.itemId, String(error)),
			)
			.finally(() => {
				if (host.running.get(row.itemId) === task)
					host.running.delete(row.itemId);
			});
		host.running.set(row.itemId, task);
	}

	async function reconcileUsage(row: Receipt) {
		const previous = row.usageRecovery;
		if (
			previous?.done ||
			previous?.refused ||
			(previous?.retryAt ?? 0) > Date.now() ||
			(previous?.tries ?? 0) >= 5 ||
			!canRecoverRunnerUsage(row)
		)
			return false;
		row.usageRecovery = {
			tries: (previous?.tries ?? 0) + 1,
			retryAt: Date.now() + 60_000,
		};
		try {
			row.usageRecovery.done = await recoverRunnerUsage(
				row,
				host.options.scope,
			);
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
		host.save(host.path({ id: row.itemId, version: row.version }), row);
		return true;
	}

	async function archiveEndedRun(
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
		if (attempt.outcome === "failed") await reconcileUsage(receipt);
		const mismatched = attempt.outcome !== receipt.outcome;
		if (mismatched) receipt.outcome = attempt.outcome;

		receipt.phase =
			["failed", "expired"].includes(attempt.outcome) ||
			(attempt.outcome === "cancelled" &&
				!receipt.laneResult &&
				!receipt.held) ||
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

	async function reconcileOpenCodeTerminalEvidence(
		receipt: Receipt,
		evidence: Extract<
			OpenCodeTerminalEvidence,
			{ kind: "terminal_result" | "terminal_error" }
		>,
	) {
		const path = host.path({ id: receipt.itemId, version: receipt.version });
		if (evidence.kind === "terminal_error") {
			receipt.phase = "settling";
			receipt.outcome = "failed";
			const statementFailure = evidence.staleReceipt
				? undefined
				: sessionStatementFailure(evidence.message, "OpenCode");
			if (statementFailure) {
				receipt.failure = {
					category: "session_store_unavailable",
					source: "runner",
					step: "execution_recovery",
					detail: statementFailure,
				};
				receipt.note = statementFailure;
			} else {
				const providerFailure = openCodeProviderFailureNote(evidence.message);
				const executor = LocalExecutorSchema.safeParse(
					receipt.session?.split(":")[0],
				).data;
				const cause = evidence.staleReceipt
					? "stale_receipt"
					: executor &&
						host.recordTurnRefusal(executor, evidence.message, providerFailure);
				if (cause) {
					receipt.failure = {
						category: cause,
						source: "runner",
						step: "execution_recovery",
					};
					receipt.note = evidence.staleReceipt
						? evidence.message
						: `${providerFailure ?? "Provider limit reached"}. Work can retry after backoff.`;
				} else {
					receipt.note = activityOutcomeText(evidence.message).slice(0, 1800);
				}
			}
			await host.recordUnpushedCommits(receipt);
			host.save(path, receipt);
			host.log(
				"terminal-evidence-reconciled",
				receipt.itemId,
				`OpenCode terminal error observed for ${receipt.attemptId}; settling failed`,
			);
			await host.settlement.settle(receipt);
			return;
		}
		const detail = await host.call<{ workItem?: DispatchItem }>([
			"work",
			"get",
			receipt.itemId,
			"--input",
			'{"detail":"full"}',
		]);
		const item = detail.workItem;
		if (item?.id !== receipt.itemId)
			throw new LaneOutcomeReadError(
				"Structured result retained: current Work is unavailable",
			);
		const isCheck = item.metadata?.reviewStep === "check";
		const admitted = admittedLaneFence({ ...item, version: receipt.version });
		receipt.outcome = "succeeded";
		receipt.note =
			receipt.answerBeforeResultCorrection ??
			activityOutcomeText(evidence.finalMessage).slice(0, 1800);
		receipt.pendingCommitProof = evidence.finalMessage;
		let declaration: LaneResultDeclaration | undefined;
		try {
			declaration = parseLaneResult(
				evidence.finalMessage,
				(warning) =>
					host.log("session-result-warning", receipt.itemId, warning),
				admitted,
			);
			if (isCheck)
				declaration = validateCheckResult(
					declaration,
					item.metadata?.reviewVersion,
				);
		} catch (error) {
			const formatted = formatLaneResultValidationError(error);
			receipt.resultFormatError = true;
			if (
				isCheck ||
				(error instanceof z.ZodError &&
					error.issues.some((issue) => issue.path[0] === "outcome"))
			) {
				receipt.outcome = "failed";
				receipt.failure = runnerFailure(error, "result_validation");
				receipt.note = formatted.slice(0, 1800);
			} else {
				receipt.note = `${formatted.slice(0, 400)} ${receipt.note}`;
			}
		}
		if (receipt.outcome === "succeeded") {
			if (!declaration)
				receipt.note = `The final answer carried no valid result declaration; Attempt evidence decides settlement. ${receipt.note}`;
			let mismatch: Error | undefined;
			let result: LaneResult | undefined;
			if (declaration) {
				try {
					result = reconcileLaneResultFence(
						declaration,
						admitted,
						(warning) => {
							host.log("session-result-warning", receipt.itemId, warning);
							receipt.note = `${warning.slice(0, 600)} ${receipt.note}`;
						},
					);
				} catch (error) {
					if (!(error instanceof LaneResultWorkMismatchError)) throw error;
					mismatch = error;
				}
			}
			if (mismatch) {
				receipt.outcome = "failed";
				receipt.failure = runnerFailure(mismatch, "result_validation");
				receipt.note = mismatch.message.slice(0, 1800);
			} else {
				receipt.laneResult = result;
				if (result?.outcome === "waiting_on_user") {
					receipt.outcome = "waiting_on_user";
					receipt.note = `Waiting on existing Interaction ${result.interactionId}; Work remains open.`;
				}
				if (result?.outcome === "blocked") {
					receipt.outcome = "cancelled";
					receipt.note = `Waiting on a ${result.blocked.kind} blocker. Work remains open.`;
				}
				if (result?.outcome === "deferred") {
					receipt.outcome = "cancelled";
					receipt.note = `Deferred: ${result.reason}. Work remains open.`;
				}
				if (result?.outcome === "landed_unverified")
					receipt.note = `Landed, result not confirmed: ${result.unverified}. ${receipt.note}`;
				if (result?.outcome === "incomplete") {
					receipt.outcome = "failed";
					receipt.note = `Accepted outcome incomplete: ${result.remaining}. ${receipt.note}`;
				}
			}
		}
		receipt.phase = "settling";
		await host.recordUnpushedCommits(receipt);
		host.save(path, receipt);
		host.log(
			"terminal-evidence-reconciled",
			receipt.itemId,
			`OpenCode terminal result observed for ${receipt.attemptId}; settling ${receipt.outcome}`,
		);
		await host.settlement.settle(receipt);
	}

	/**
	 * A lost admission response leaves the receipt "unknown". Canonical
	 * Attempts decide it: adopt this session's Attempt, or re-admit when none
	 * exists. Admission itself re-checks history, so no second live Attempt.
	 */
	async function resolveUnknownAdmission(receipt: Receipt) {
		const path = host.path({ id: receipt.itemId, version: receipt.version });
		let history: { data: WorkAttempt[]; nextCursor: string | null };
		try {
			history = await host.proof.admissionHistory(receipt.itemId);
		} catch (error) {
			receipt.admissionCheckFailures =
				(receipt.admissionCheckFailures ?? 0) + 1;
			receipt.recheckAt =
				Date.now() +
				Math.min(
					15 * 60_000,
					60_000 * 2 ** (receipt.admissionCheckFailures - 1),
				);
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
			await recoverOrphan(receipt, { ...history, data: candidates });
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

	async function recoverOrphan(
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
				await reconcileOpenCodeTerminalEvidence(receipt, evidence);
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
					resumeAfterRestart(receipt, attempt);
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
			await reconcileUsage(receipt);
			return;
		}
		await archiveEndedRun(receipt, attempt);
		await host.settlement.complete(receipt, true);
	}

	/** A failed fence read must not abort the pass; retry it with backoff. */
	async function retrySettlement(receipt: Receipt) {
		try {
			if (receipt.leaseRejected) return;
			await recoverSettlement(receipt);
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
				Math.min(
					2 * 60_000,
					60_000 * 2 ** (receipt.settlementCheckFailures - 1),
				);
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

	async function recoverSettlement(receipt: Receipt) {
		if (receipt.phase === "failed")
			receipt.recheckAt = Date.now() + 15 * 60_000;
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
			await archiveEndedRun(receipt, attempt);
			await host.settlement.complete(receipt, true);
		} else if (
			attempt.expiresAt &&
			Date.parse(attempt.expiresAt) > Date.now()
		) {
			if (host.refusedBridges.has(attempt.id)) return;
			if (receipt.sessionRecovery === "pending") {
				if (
					!host.stopping &&
					!host.running.has(receipt.itemId) &&
					!host.preparing.has(receipt.itemId)
				)
					resumeAfterRestart(receipt, attempt);
				return;
			}
			if (!isSettlementOutcome(receipt.outcome)) {
				const evidence = readOpenCodeTerminalEvidence(receipt);
				if (
					evidence.kind === "terminal_result" ||
					evidence.kind === "terminal_error"
				) {
					await reconcileOpenCodeTerminalEvidence(receipt, evidence);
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
						(await stopForResume(receipt))
					) {
						receipt.phase = "admitted";
						delete receipt.outcome;
						host.save(path, receipt);
						resumeAfterRestart(receipt, attempt);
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
			if (receipt.pendingCommitProof === undefined)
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

	async function reconcileRetained(
		row: Receipt,
		essentialOnly = false,
	): Promise<boolean> {
		if (host.running.has(row.itemId) || host.maintenance.has(row.itemId))
			return false;
		if (
			!essentialOnly &&
			(row.phase === "deferred" || row.phase === "settled") &&
			(row.outcome === "expired" ||
				(row.outcome === "failed" && !row.telemetry?.usage)) &&
			(await reconcileUsage(row))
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
			await resolveUnknownAdmission(row);
			return true;
		}

		if (!host.running.has(row.itemId) && (!row.pid || !alive(row.pid))) {
			if (["running", "admitted"].includes(row.phase) && row.attemptId) {
				await recoverOrphan(row);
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
			await retrySettlement(row);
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

	/**
	 * A finished run without a valid declaration is not automatically a
	 * failure: a commit already landed under this Attempt's custody or its
	 * session left a result comment proves the delivery itself. When recovery
	 * finds landed commits without a valid declaration, it settles
	 * landed_unverified and leaves the Work open unless the Attempt's last note
	 * or result clearly says the scope is done. Only then does the dispatcher
	 * write the recovered outcome under the admitted fence; the ordinary
	 * settlement proof still runs after it.
	 */
	async function recoverUndeclaredResult(receipt: Receipt) {
		let detail: { workItem?: DispatchItem; comments?: WorkItemComment[] };
		try {
			detail = await host.call(
				["work", "get", receipt.itemId, "--input", '{"detail":"full"}'],
				receipt.session,
				receipt.executorKey,
			);
		} catch (error) {
			throw new LaneOutcomeReadError(String(error));
		}
		const comment = (detail.comments ?? [])
			.filter(
				(row) =>
					row.authorType === "external_agent" &&
					row.authorId === receipt.executorKey &&
					isRecord(row.metadata) &&
					row.metadata.agentSession === receipt.session,
			)
			.at(-1);
		const evidence = [
			receipt.commits?.length
				? `${receipt.commits.length} landed commit${receipt.commits.length === 1 ? "" : "s"}`
				: undefined,
			comment ? `result comment ${comment.id}` : undefined,
		].filter(Boolean);
		const contract = detail.workItem?.acceptanceContract;
		if (
			!evidence.length ||
			detail.workItem?.id !== receipt.itemId ||
			detail.workItem.version !== receipt.version ||
			detail.workItem.disposition !== "accepted" ||
			!contract ||
			!Number.isInteger(contract.version) ||
			contract.version < 1 ||
			typeof contract.doneLooksLike !== "string" ||
			!contract.doneLooksLike
		) {
			receipt.outcome = "failed";
			receipt.note = `Accepted outcome was not explicitly declared completed and no landed commit or session result comment proves this Attempt delivered. Work remains open. ${receipt.note}`;
			return;
		}
		if (
			receipt.commits?.length &&
			!undeclaredResultClaimsScopeDone(
				receipt.pendingCommitProof,
				comment?.body,
			)
		) {
			receipt.laneResult = {
				outcome: "landed_unverified",
				workItemId: receipt.itemId,
				workVersion: receipt.version,
				contractVersion: contract.version,
				outcomeText: contract.doneLooksLike,
				unverified:
					"Attempt landed commits without a result declaration confirming the scope is done; verification is required.",
			};
			await host.proof.checkResultFence(receipt);
			receipt.outcome = "landed_unverified";
			receipt.note = `Result declaration recovered as landed_unverified from Attempt evidence (${evidence.join(", ")}); Work remains open for verification. ${receipt.note}`;
			return;
		}
		receipt.laneResult = {
			outcome: "completed",
			workItemId: receipt.itemId,
			workVersion: receipt.version,
			contractVersion: contract.version,
			outcomeText: contract.doneLooksLike,
		};
		await host.proof.checkResultFence(receipt);
		receipt.note = `Result declaration recovered from Attempt evidence (${evidence.join(", ")}). ${receipt.note}`;
	}
	return {
		stopForResume,
		resumeAfterRestart,
		turnEndRetryDelayMs,
		recoverPendingTurnEnd,
		archiveEndedRun,
		reconcileUsage,
		reconcileOpenCodeTerminalEvidence,
		resolveUnknownAdmission,
		recoverOrphan,
		retrySettlement,
		reconcileRetained,
		recoverUndeclaredResult,
	};
}
