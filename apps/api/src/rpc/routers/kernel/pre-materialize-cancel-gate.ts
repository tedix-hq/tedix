import { KERNEL_RUNTIME_BACKEND } from "../../../kernel/kernel-runtime-backend";
import type { KernelTurnWorkDeps } from "./turn-work-contracts";
import { emitProgress } from "./turn-work-progress";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import type { HomePlan } from "@tedix/api-contract/schemas/kernel-runtime";
import { transitionKernelRuntimeRunStatus } from "@tedix/db/queries/kernel-run-updates";
import { settleKernelSubmission } from "../../../kernel/runtime-submission-bridge";
import { type AutoDelegationDispatchResult } from "./auto-dispatch";
import { homeNarrationMetadata } from "./home-narration";

/**
 * Pre-materialize cancel gate (P0). An operator cancel that landed while the
 * kernel was in flight already won the run-row status; this settles the turn
 * with a short truthful canceled marker instead of materializing the routed
 * answer/ack. Also the landing spot for an aborted planner pass
 * (`AbortController.abort()` from `KernelDO.cancelTurn` — see
 * `docs/engineering/cognition/kernel-execution-model.md` "Operator cancel"): the aborted
 * kernel call rejects, `kernelResult` is null, but `currentRunStatus` already
 * reads "canceled" (`cancelKernelRunCore` durably marks the run canceled
 * before calling the DO's `cancelTurn`), so this same gate settles it as a
 * clean cancel — never as a model-unavailable provider failure. Returns
 * `null` when the run was not canceled, so the caller falls through to the
 * normal terminal-patch + settle path.
 */
export async function runPreMaterializeCancelGate(params: {
	deps: KernelTurnWorkDeps;
	organizationId: string;
	conversationId: string;
	runId: string;
	userMessageId: string;
	assistantMessageId: string;
	createdAt: string;
	assistantAt: string;
	completedAt: string;
	homePlan: HomePlan | null;
	runRowMetadata: Record<string, unknown>;
	runtimeMetadata: Record<string, unknown>;
	canceledBeforeDispatch: boolean;
	currentRunStatus: string | null;
	currentRunMetadata: Record<string, unknown> | null;
	autoDispatchSucceeded: boolean;
	autoDelegatedTediId: string | null;
	autoChildRunId: string | null;
	autoDispatch: AutoDelegationDispatchResult | null;
}) {
	const {
		deps,
		organizationId,
		conversationId,
		runId,
		userMessageId,
		assistantMessageId,
		createdAt,
		assistantAt,
		completedAt,
		homePlan,
		runRowMetadata,
		runtimeMetadata,
		canceledBeforeDispatch,
		currentRunStatus,
		currentRunMetadata,
		autoDispatchSucceeded,
		autoDelegatedTediId,
		autoChildRunId,
		autoDispatch,
	} = params;

	// ── Pre-materialize cancel gate (P0) ───────────────────────────────────────
	// An operator cancel that landed while the kernel was in flight already won
	// the run-row status (the terminal patch below is guarded `WHERE
	// status='running'`). Settle the canceled turn with a short truthful marker
	// message: it becomes the turn's completion content, so Tedix OS renders it
	// with no frontend change. No run.completed event is written — the cancel
	// core already emitted run.canceled. Why the gate exists:
	// `docs/engineering/cognition/kernel-execution-model.md`.
	const turnCanceled =
		canceledBeforeDispatch || currentRunStatus === "canceled";
	if (turnCanceled) {
		emitProgress(deps, "Canceled");
		const canceledContent = autoDispatchSucceeded
			? "Turn canceled — stopping the delegated run."
			: "Turn canceled — no work was dispatched.";
		// A dispatch that slipped through before the cancel landed: persist the
		// parent↔child link onto the (already canceled) run row — the cancel core
		// saw childRunId null and skipped its child-stop cascade, and the guarded
		// terminal patch below will never link it. With the link durable, the
		// run-set reconcile stops the still-running child on the next read.
		// Status is deliberately NOT touched (`WHERE status='canceled'`).
		if (autoDispatchSucceeded && autoDelegatedTediId && autoChildRunId) {
			const canceledLinkMetadata = {
				...currentRunMetadata,
				childConversationId: autoDispatch?.childConversationId ?? null,
				childRunId: autoChildRunId,
				delegatedTediId: autoDelegatedTediId,
				delegationStatus: autoDispatch?.status ?? "queued",
				homeAutoDispatch: {
					delegatedTediId: autoDelegatedTediId,
					childRunId: autoChildRunId,
					status: autoDispatch?.status ?? "queued",
					canceledAfterDispatch: true,
				},
			};
			try {
				await transitionKernelRuntimeRunStatus(deps.db, {
					id: runId,
					organizationId,
					fromStatus: "canceled",
					patch: {
						delegatedTediId: autoDelegatedTediId,
						childRunId: autoChildRunId,
						metadata: canceledLinkMetadata,
					},
				});
			} catch (error) {
				console.warn({
					component: "kernel.turn_work",
					event: "canceled_child_link_persist_failed",
					error: safeExceptionTopology(error),
				});
			}

			// Do not wait for the next Tedix OS run-set poll to discover the link. The
			// child may finish during that read interval, which previously produced
			// a contradictory `Completed` receipt after the parent was canceled.
			// Stop now through the same canonical cognitiveRuntime.stopRun path;
			// The durable child link above remains the retry/backstop if this
			// best-effort RPC fails or the Worker is interrupted mid-call.
			if (deps.stopCanceledAutoDelegation) {
				try {
					await deps.stopCanceledAutoDelegation({
						organizationId,
						delegatedTediId: autoDelegatedTediId,
						childRunId: autoChildRunId,
						childConversationId: autoDispatch?.childConversationId ?? null,
						reason: "Parent Home run canceled by operator",
					});
				} catch (error) {
					console.warn({
						component: "kernel.turn_work",
						event: "canceled_child_stop_failed",
						error: safeExceptionTopology(error),
					});
				}
			}
		}
		const canceledEvent = await deps.insertKernelRuntimeEvent({
			organizationId,
			kind: "message.completed",
			conversationId,
			runId,
			messageId: assistantMessageId,
			...(autoDispatchSucceeded && autoDelegatedTediId
				? { delegatedTediId: autoDelegatedTediId }
				: {}),
			...(autoDispatchSucceeded && autoChildRunId
				? { childRunId: autoChildRunId }
				: {}),
			payload: {
				role: "assistant",
				content: canceledContent,
				channel: "home",
				metadata: {
					homeSubject: true,
					turnCanceled: true,
					// One delegation = one row: when the dispatch had already landed
					// this turn also carries the delegation receipt, whose status slot
					// resolves to "Canceled". The prose ("Turn canceled — stopping the
					// delegated run.") restates it, so the read path blanks it. The
					// no-dispatch variant ("Turn canceled — no work was dispatched.")
					// is not stamped: it renders no receipt, so its prose is the only
					// record the operator's cancel landed.
					...(autoDispatchSucceeded
						? homeNarrationMetadata("turn_canceled_delegated")
						: {}),
					approvalRequestId: null,
					delegatedTediId: autoDispatchSucceeded ? autoDelegatedTediId : null,
					childConversationId: autoDispatchSucceeded
						? (autoDispatch?.childConversationId ?? null)
						: null,
					childRunId: autoDispatchSucceeded ? autoChildRunId : null,
					delegationError: null,
					delegationWorkOrder: null,
					homePlan,
				},
			},
			runtimeMetadata: { ...runtimeMetadata, turnCanceled: true },
			createdAt: assistantAt,
		});
		// Exactly-once submission settle: the operator cancel is this run's
		// terminal outcome (fail-soft inside the helper).
		await settleKernelSubmission(deps.db, {
			runId,
			organizationId,
			conversationId,
			outcome: "canceled",
		});
		const canceledProgress = deps.homeRunProgress({
			eventCount: 0,
			status: "canceled",
		});
		const canceledRun: HomeRun = {
			id: runId,
			organizationId,
			conversationId,
			status: "canceled",
			inputMessageId: userMessageId,
			outputMessageId: assistantMessageId,
			delegatedTediId: autoDispatchSucceeded ? autoDelegatedTediId : null,
			childRunId: autoDispatchSucceeded ? autoChildRunId : null,
			runtime: {
				backend: KERNEL_RUNTIME_BACKEND,
				externalId: runId,
				metadata: { ...runtimeMetadata, turnCanceled: true },
			},
			startedAt: createdAt,
			completedAt,
			createdAt,
			updatedAt: completedAt,
			metadata: currentRunMetadata ?? runRowMetadata,
			progress: canceledProgress,
		};
		return {
			idempotencyKey: runId,
			conversationId,
			// The enqueue contract has no `canceled` member; the turn is finished,
			// and the run snapshot carries the truth (run.status === "canceled").
			status: "completed" as const,
			run: canceledRun,
			homePlan: undefined,
			assistantMessage: {
				id: assistantMessageId,
				organizationId,
				conversationId,
				runId,
				role: "assistant" as const,
				status: "completed" as const,
				content: canceledContent,
				runtime: canceledEvent.runtime,
				createdAt: canceledEvent.createdAt,
				startedAt: canceledEvent.createdAt,
				completedAt,
				metadata: canceledEvent.payload,
			},
			error: undefined,
		};
	}
	return null;
}
