/** Stale-submission safety net for the scheduled reconciliation sweep. */
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type { BaseContext } from "../rpc/context";
import { injectAgentMessage } from "@tedix/provisioning";
import { errorMessage } from "@tedix/worker-kit/error-message";
import {
	decideKernelRedrive,
	decideKernelSubmissionRecovery,
	decideTediSubmissionRecovery,
	kernelCrashLeaseMs,
	parseDbTimestampMs,
	submissionLivenessFloorMs,
} from "./submission-recovery-decisions";
import {
	requeueTediSubmissionInPlace,
	type TediRequeueDeps,
} from "./tedi-submission-requeue";
import { loadRuntimeSubmissionBridge, loadTediHelpers } from "./kernel-lazy";
import type { RunReconcileHost } from "./kernel-run-reconcile";
import type { KernelTurnWorkInput } from "../rpc/routers/kernel/turn-work-contracts";
import { isCapacityDeferredDelegation } from "./delegation-deferral";
import { savedRedriveInput } from "./redrive-input";

import {
	readTediRunStatus,
	recoverParentFromChildStatus,
	scanStaleRunningSubmissions,
	sweepReservedSubmissionLatches,
} from "./kernel-stale-submission-sweep";

/**
 * A `tedi_message` run that emits no event for this long, with no terminal event,
 * is treated as crashed and terminalized. Deliberately generous — well beyond any
 * normal turn + tool call — so a live (merely slow) turn is never terminalized.
 */
const TEDI_CRASH_LEASE_MS = 30 * 60_000;
/**
 * A kernel run stuck `running`/`queued` with no liveness signal (latest `kernel_runtime_events.createdAt` for the run,
 * or the submission's own `updatedAt`) for this long is treated as crashed (DO eviction mid-turn) and terminalized.
 * Conservative: the Code Mode ceiling is 300 000 ms (5 min), and multi-hop/fan-out turns can be slow — 15 min gives
 * substantial headroom before the sweep fires a crash-terminalization.
 */
const KERNEL_CRASH_LEASE_MS = 15 * 60_000;

/**
 * Stale-submission safety net (durable-submission recovery). A kernel run can
 * terminalize while its `runtime_submissions` row is left `running` — every
 * `settleKernelSubmission` call is fail-soft, so a settle can be missed, and an
 * already-terminal run is not in this sweep's non-terminal run scan, so nothing
 * else catches the orphaned submission (it sits `running` forever, corrupting
 * the exactly-once accounting + the resume receipt's `closed` signal). This
 * lists the org's stale `running` submissions, re-reads each kernel submission's
 * canonical D1 run status, and settles it exactly-once only when the run is
 * already terminal — `kernelRunStatusToSubmissionOutcome` returns null for a
 * non-terminal/in-flight run, so live work is never settled or raced, and
 * `settleKernelSubmission` is itself exactly-once (a concurrent settle is a
 * no-op). Fail-soft. Scope: all three subjects, each via its canonical D1 truth
 * (no external poll) —
 *  - kernel: the kernel run row status;
 *  - tedi (`tedi_message`): the tedi runtime-event ledger — settle on a terminal
 *    event, or terminalize a crashed run (no terminal event, silent past
 *    {@link TEDI_CRASH_LEASE_MS}); the run's own event stream is the liveness
 *    signal, so a live (merely slow) turn is never terminalized;
 *  - tedi (`skill_workflow`): `skill_runs.status`, which the skill-runtime's own
 *    reconciler cron pushes to terminal independent of any client poll.
 */
export async function reconcileStaleSubmissions(
	host: RunReconcileHost,
	context: BaseContext,
	organizationId: string,
): Promise<void> {
	try {
		const submissionBridge = await loadRuntimeSubmissionBridge();
		const nowMs = Date.now();
		const stale = await scanStaleRunningSubmissions(
			context.db,
			organizationId,
			nowMs,
		);
		let reconciled = 0;
		let requeued = 0;
		for (const submission of stale) {
			if (!submission.runId) continue;
			if (submission.subjectKind === "kernel") {
				try {
					const runRow = await (
						await import("@tedix/db/queries/kernel-do-storage")
					).getKernelRunForRecovery(context.db, {
						id: submission.runId,
						organizationId,
					});
					if (!runRow) continue; // no run row → orphan; leave for a heartbeat-gated pass
					// Waiting for a free slot on its target is not a crash; the reconcileRuns sweep starts it.
					if (isCapacityDeferredDelegation(runRow)) continue;
					const crashLeaseMs = kernelCrashLeaseMs({
						kernelRoute: (runRow.metadata as Record<string, unknown> | null)
							?.kernelRoute,
						delegatedTediId: runRow.delegatedTediId,
						childRunId: runRow.childRunId,
						defaultLeaseMs: KERNEL_CRASH_LEASE_MS,
					});
					// Liveness signal: prefer the run's own latest-event timestamp (kept current by insertKernelRuntimeEvent's
					// latestEventAt patch), falling back to the run row's updatedAt, then the submission's updatedAt.
					const lastSignalRaw =
						runRow.latestEventAt ?? runRow.updatedAt ?? submission.updatedAt;
					const lastSignalMs = parseDbTimestampMs(lastSignalRaw);
					const recovery = {
						runStatus: runRow.status,
						abortRequestedAt: submission.abortRequestedAt,
						lastSignalMs,
						nowMs,
						crashLeaseMs,
					};
					const outcome = decideKernelSubmissionRecovery(recovery);
					if (!outcome) continue;
					const conversationId =
						submission.conversationId ?? runRow.conversationId;
					// Crash terminalization: the run row is still non-terminal (running/queued) but the DO died — patch it to failed
					// so the run row is consistent with the submission settle that follows. For delegation parents, re-check current
					// child evidence before crashing. Fresh activity keeps a waiting parent alive; substantive completion settles the
					// parent completed instead of failing (the firecrawl pattern: child completes at t0, parent crash-fails at t0+18m
					// because the DO was evicted with the run still running). An unavailable
					// child ledger defers crash-failure until its execution can be observed.
					const isCrashTerminalization =
						submissionBridge.kernelRunStatusToSubmissionOutcome(
							runRow.status,
						) === null;
					if (isCrashTerminalization) {
						const delegatedTediId = runRow.delegatedTediId;
						const childRunId = runRow.childRunId;
						if (
							typeof delegatedTediId === "string" &&
							delegatedTediId.length > 0 &&
							typeof childRunId === "string" &&
							childRunId.length > 0
						) {
							const childRecovery = await recoverParentFromChildStatus(
								context,
								submissionBridge,
								{
									organizationId,
									runId: submission.runId,
									conversationId,
									delegatedTediId,
									childRunId,
									runRow,
									recovery,
								},
							);
							if (childRecovery === "settled") reconciled += 1;
							if (childRecovery !== "proceed") continue;
						}
						// Pre-side-effect crash → re-drive instead of sealing failed. The inline kernel routing turn is wrap-or-lose on a
						// deploy/DO eviction; if it crashed before deciding a route and before dispatching a delegation it did nothing
						// externally, so re-running it (bounded by the durable attempt budget) is safe by construction.
						// decideKernelRedrive demands affirmative kernelRoute===null + null delegation columns — anything else, or a
						// spent budget, falls through to the crash-fail below.
						const runMetadata =
							(runRow.metadata as Record<string, unknown> | null) ?? {};
						// A recorded delegation decision is past routing even if the route marker was never written.
						if (
							runMetadata.homeDelegation == null &&
							decideKernelRedrive({
								runStatus: runRow.status,
								// Pass the marker as stored: null means "not routed yet", absent proves nothing.
								kernelRoute: runMetadata.kernelRoute as
									| string
									| null
									| undefined,
								delegatedTediId,
								childRunId,
								abortRequestedAt: submission.abortRequestedAt,
								attemptCount: submission.attemptCount ?? 0,
								maxRetry: submission.maxRetry ?? 10,
								lastSignalMs,
								nowMs,
								crashLeaseMs,
							}) === "redrive"
						) {
							const stamp = savedRedriveInput(runMetadata.redriveInput);
							if (stamp) {
								const redriveCount =
									(typeof runMetadata.redriveCount === "number"
										? runMetadata.redriveCount
										: 0) + 1;
								const redriveMetadata = {
									...runMetadata,
									redriveCount,
								};
								// CAS-reset: re-drive only while still non-terminal and unrouted (a
								// concurrent real completion/route wins the race; 0 rows → skip).
								const reset = await (
									await import("@tedix/db/queries/kernel-do-storage")
								).claimUnroutedKernelRunForRedrive(context.db, {
									id: submission.runId,
									organizationId,
									expectedStatus: runRow.status,
									patch: {
										updatedAt: new Date().toISOString(),
										metadata: redriveMetadata,
									},
								});
								if (reset) {
									// Durable attempt bump bounds re-drive across repeated
									// deploys (attemptCount lives in D1, survives DO restarts).
									await (
										await import("@tedix/db/queries/runtime-submissions/attempts")
									).startAttempt(context.db, {
										submissionId: submission.id,
										organizationId,
										recovered: true,
									});
									// Reconstruct the turn input from the stamp + the row's metadata, and re-schedule the planner step (the same
									// alarm path the async planner uses). Leaves the submission running — the re-driven turn settles it on
									// completion.
									const redriveTurnInput: KernelTurnWorkInput = {
										...stamp,
										runRowMetadata: redriveMetadata,
									};
									await host.schedule(0, "runPlannerStep", redriveTurnInput);
									console.warn(
										`[kernel.sweep] re-drove pre-side-effect crashed kernel run=${submission.runId} attempt=${(submission.attemptCount ?? 0) + 1}`,
									);
									reconciled += 1;
								}
								// Claim lost: the run was routed or settled after this read. Leave it for the next sweep's fresh read.
								continue;
							}
						}
						// Align the run-row patch with the decided outcome: an abort-driven terminalization (durable operator stamp,
						// outcome "canceled") records the honored intent; anything else is the crash-fail.
						const abortDriven = outcome === "canceled";
						const now = new Date().toISOString();
						const terminalizeReason = abortDriven
							? "operator abort honored at recovery"
							: "runtime crash — kernel DO eviction with no terminal run status before crash-lease expiry";
						const patched = await (
							await import("@tedix/db/queries/kernel-do-storage")
						).transitionKernelRunForRecovery(context.db, {
							id: submission.runId,
							organizationId,
							expectedStatus: runRow.status,
							patch: {
								status: abortDriven ? "canceled" : "failed",
								progressLabel: abortDriven ? "Canceled" : "Crashed",
								progressDetail: terminalizeReason,
								completedAt: now,
								updatedAt: now,
							},
						});
						if (!patched) continue;
					}
					const abortDrivenSettle =
						isCrashTerminalization && outcome === "canceled";
					await submissionBridge.settleKernelSubmission(context.db, {
						runId: submission.runId,
						organizationId,
						conversationId,
						outcome,
						// Abort-driven settles pin the observed attempt (Port 2 fence) so
						// the honored intent is attributed to the attempt that owned it.
						...(abortDrivenSettle
							? { attemptId: submission.currentAttemptId }
							: {}),
						error: isCrashTerminalization
							? abortDrivenSettle
								? "operator abort honored at recovery"
								: "runtime crash — kernel DO eviction with no terminal run status before crash-lease expiry"
							: null,
					});
					reconciled += 1;
				} catch (kernelReconcileError) {
					console.warn("[kernel] submission reconcile error for run", {
						runId: submission.runId,
						exception: safeExceptionTopology(kernelReconcileError),
					});
				}
			} else if (
				submission.subjectKind === "tedi" &&
				submission.sourceKind === "tedi_message" &&
				submission.tediId
			) {
				// Tedi message run: canonical truth is the tedi runtime-event ledger (the choke point that normally settles on a
				// terminal event). Settle from a terminal event if one already exists (a missed fail-soft choke-point settle);
				// otherwise use the run's own event stream as the liveness signal — if it stopped emitting past the crash lease,
				// the turn died, so terminalize it. skill_workflow needs a skill-runtime poll — deferred.
				const { terminalEvent, latestEventAt } = await readTediRunStatus(
					context.db,
					{
						organizationId,
						tediId: submission.tediId,
						runId: submission.runId,
					},
				);
				// Liveness floor: max(latest event timestamp, submission.updatedAt) — the run is alive while either its event
				// stream emits or its submission row advances (a just-requeued row bumps updatedAt while the latest event is still
				// the pre-crash one; without the max it would look stale again on the very next pass and burn the budget).
				const decision = decideTediSubmissionRecovery({
					terminalEventKind: terminalEvent,
					// Phase-aware recovery: engage the journal phase + durable retry budget so a provably-pre-provider crash is
					// distinguished from a crashed-mid-execution turn, plus the durable operator abort intent.
					phase: submission.phase,
					inputAppliedAt: submission.inputAppliedAt,
					abortRequestedAt: submission.abortRequestedAt,
					attemptCount: submission.attemptCount ?? 0,
					maxRetry: submission.maxRetry ?? 10,
					lastSignalMs: submissionLivenessFloorMs(
						latestEventAt,
						submission.updatedAt,
					),
					nowMs,
					crashLeaseMs: TEDI_CRASH_LEASE_MS,
				});
				if (!decision) continue;
				// A "requeue" decision is a provably-pre-provider crash (no side effects) that is safe to re-dispatch in place:
				// append a recovered attempt and re-inject the original input under the same clientRequestId. The executor's
				// terminal branches settle the row themselves; a successful requeue leaves it running.
				if (decision === "requeue") {
					const requeueDeps: TediRequeueDeps = {
						loadTedi: async (tediId) =>
							(await import("@tedix/db/queries/tedi-reads")).getTediById(
								context.db,
								tediId,
							),
						inject: async (injectArgs) => {
							const provConfig = (
								await loadTediHelpers()
							).getProvisioningConfig(injectArgs.tedi, context.env);
							if (!provConfig) {
								return {
									success: false,
									error: "tedi runtime route is not configured",
								};
							}
							const injected = await injectAgentMessage(provConfig, {
								message: injectArgs.message,
								session: injectArgs.session,
								...(injectArgs.attachments?.length
									? { attachments: injectArgs.attachments }
									: {}),
								clientRequestId: injectArgs.clientRequestId,
								...(injectArgs.metadata
									? { metadata: injectArgs.metadata }
									: {}),
								async: true,
							});
							return { success: injected.success, error: injected.error };
						},
					};
					const result = await requeueTediSubmissionInPlace(
						context.db,
						requeueDeps,
						{
							submission,
							organizationId,
						},
					);
					if (result.requeued) {
						requeued += 1;
						console.warn(
							`[kernel.sweep] requeued pre-input crashed tedi run=${submission.runId} attempt=${(submission.attemptCount ?? 0) + 1}`,
						);
					} else if (
						result.reason !== "lost_latch" &&
						result.reason !== "budget_spent"
					) {
						// Terminal executor branch (aborted / input_missing / tedi_missing / inject_failed) settled the row exactly-once.
						reconciled += 1;
					}
					continue;
				}
				const abortDriven = !terminalEvent && decision === "canceled";
				await submissionBridge.settleTediSubmission(context.db, {
					runId: submission.runId,
					organizationId,
					outcome: decision,
					// Abort-driven settles pin the observed attempt (Port 2 fence).
					...(abortDriven ? { attemptId: submission.currentAttemptId } : {}),
					error: terminalEvent
						? null
						: abortDriven
							? "operator abort honored at recovery"
							: "runtime crash — no terminal run event before crash-lease expiry",
				});
				reconciled += 1;
			} else if (
				submission.subjectKind === "tedi" &&
				submission.sourceKind === "skill_workflow"
			) {
				// Skill workflow: canonical D1 truth is skill_runs.status, which the skill-runtime's own reconciler cron pushes to
				// terminal even with no client poll. The gap is only the submission settle — today it fires solely from the
				// client-driven runWorkflowStatus path, so a completed-but-never-polled workflow leaves its submission running.
				// Settle exactly-once once skill_runs is terminal; otherwise leave (not yet terminal, or the skill-runtime cron
				// hasn't reconciled it yet).
				const skillRun = await (
					await import("@tedix/db/queries/skill-runs/reports")
				).getSkillRun(
					context.db,
					submission.runId,
					organizationId,
					context.env.ENVIRONMENT,
				);
				if (!skillRun) continue;
				// A failed admission marker is a repairable pre-engine state, and an open restart intent is still fencing the prior
				// terminal snapshot. Neither may settle the current submission attempt.
				if (
					skillRun.restartRequestedAt ||
					submissionBridge.isPendingSkillWorkflowAdmission(skillRun)
				) {
					continue;
				}
				const outcome = submissionBridge.kernelRunStatusToSubmissionOutcome(
					skillRun.status,
				);
				if (!outcome) continue;
				await submissionBridge.settleTediSubmission(context.db, {
					runId: submission.runId,
					organizationId,
					outcome,
					expectedWorkflowExecutionEpoch: skillRun.executionEpoch ?? 0,
				});
				reconciled += 1;
			}
		}

		const reservedSwept = await sweepReservedSubmissionLatches(
			context,
			submissionBridge,
			organizationId,
			nowMs,
		);

		// Visibility into the self-heal: how many orphaned submissions this pass
		// reconciled (and how many stale rows it scanned). Silent on a no-op pass.
		if (reconciled > 0 || requeued > 0 || reservedSwept > 0) {
			console.log(
				JSON.stringify({
					service: "kernel",
					event: "stale_submission_reconcile",
					organizationId,
					reconciled,
					requeued,
					scanned: stale.length,
					reservedSwept,
				}),
			);
		}
	} catch (error) {
		console.warn(
			"[kernel] stale-submission reconcile failed",
			errorMessage(error),
		);
	}
}
