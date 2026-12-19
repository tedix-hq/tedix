import { deriveIdempotencyKey } from "@tedix/tedi-session/session-turns";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { cronSuppressionReason } from "./cron-budget-control";
import { summarizeCronTurnTransitions } from "./cron-execution-stamps";
import { delegatedWorkLeaseTerminalKey } from "./delegated-work-lease-keys";
import {
	isDurableObjectTurnResetError,
	isTransientWorkflowRedriveError,
} from "./durable-object-recovery";
import { turnRetryDelaySeconds } from "./facet-turn-admission";
import { releaseOnExit } from "./rpc-lifetime";
import { isTerminalFailureWorkflowResult } from "./runtime-error-settlement";
import { logTediRuntimeFailure } from "./runtime-failure-log";
import type {
	RuntimeWorkflowHost,
	WorkflowTerminalPoll,
} from "./runtime-workflow-host";
import { workflowRunIsTerminal } from "./workflow-run-liveness";
import type { WorkflowDispatchContext } from "./workflow-start-watchdog";
import {
	decideWorkflowTerminalReconciliation,
	reconcileWorkflowOnce,
	turnFailureNoticeText,
	WORKFLOW_TERMINAL_MAX_REDRIVES,
	WORKFLOW_TERMINAL_RECONCILE_DELAY_SECONDS,
	WORKFLOW_TERMINAL_RECONCILE_MAX_POLLS,
	workflowRetryOwnershipPayload,
	workflowTerminalReconcileDelaySeconds,
} from "./workflow-terminal-reconciliation";

export const runtimeWorkflow = {
	async onWorkflowComplete(
		this: RuntimeWorkflowHost,
		workflowName: string,
		workflowId: string,
		result?: unknown,
	): Promise<void> {
		console.log(
			`[isolate.workflow] complete name=${workflowName} id=${workflowId}`,
		);
		if (this.unknownRecord(result)?.stopReason === "run_terminal") {
			await this.clearWorkflowDispatch(workflowId, "terminal");
			await this.clearFanoutSlot(workflowId);
			return;
		}
		const cronSuppression = cronSuppressionReason(result);
		if (cronSuppression) {
			try {
				await this.suppressCronAfterBudgetFailure(workflowId, cronSuppression);
			} catch (error) {
				// Never strand the logical run if the suppression marker cannot be
				// persisted. Atomic provider admission remains the final backstop.
				console.warn(
					"[isolate.cron] failed to persist budget suppression marker",
					{ exception: exceptionTopology(error) },
				);
			}
		}
		if (isTerminalFailureWorkflowResult(result)) {
			await this.settleWorkflowFailure(workflowId, result.error, {
				assistantText: result.text || undefined,
			});
			return;
		}
		await this.settleWorkflowSuccess(workflowId, result);
	},

	async onWorkflowError(
		this: RuntimeWorkflowHost,
		workflowName: string,
		workflowId: string,
		error: string,
	): Promise<void> {
		console.warn(
			`[isolate.workflow] error name=${workflowName} id=${workflowId}: ${error}`,
		);
		const key = `wfctx:${workflowId}`;
		const dispatchCtx = await this.ctx.storage
			.get<WorkflowDispatchContext>(key)
			.catch(() => undefined);
		if (workflowName === "CHAT_TURN_WORKFLOW" && dispatchCtx) {
			if (
				await workflowRunIsTerminal(
					await this.getPlatformClient(),
					dispatchCtx.runId,
					dispatchCtx.userTs,
				)
			) {
				await this.clearWorkflowDispatch(workflowId, "terminal");
				await this.clearFanoutSlot(workflowId);
				return;
			}
			await this.ctx.storage.put<WorkflowDispatchContext>(key, {
				...dispatchCtx,
				latestAttemptError: error,
				errorCallbackCount: (dispatchCtx.errorCallbackCount ?? 0) + 1,
			});
			// The callback is attempt-scoped: after a transient loss the native
			// instance (or the re-drive below) still reruns this turn, so claim the
			// run before the platform orphan sweep fails it in the silent gap.
			if (
				isTransientWorkflowRedriveError(error) &&
				(dispatchCtx.redriveCount ?? 0) < WORKFLOW_TERMINAL_MAX_REDRIVES
			)
				await this.recordWorkflowRetryOwnership(
					dispatchCtx,
					workflowRetryOwnershipPayload({
						operation: "workflow_attempt_retry",
						redriveCount: dispatchCtx.redriveCount ?? 0,
						error,
						now: Date.now(),
					}),
				);
			await this.reconcileChatWorkflowTerminal({
				workflowInstanceId: workflowId,
				attempt: 0,
			});
			return;
		}

		// Preserve the existing behavior for callbacks without Tedix's durable
		// ChatTurnWorkflow dispatch context.
		await this.settleWorkflowFailure(workflowId, error);
	},

	broadcastWorkflowFailure(
		this: RuntimeWorkflowHost,
		workflowId: string,
		error: string,
	): void {
		// Broadcast a turn-level error frame so live clients aren't left hanging.
		try {
			this.broadcast(
				JSON.stringify(
					this.workflowEvent(
						"error",
						{
							stream: "error",
							data: { message: error, workflowId },
						},
						0,
					),
				),
			);
		} catch {
			/* no connections */
		}
	},

	async settleWorkflowFailure(
		this: RuntimeWorkflowHost,
		workflowId: string,
		error: string,
		options?: { assistantText?: string },
	): Promise<void> {
		const context = await this.ctx.storage.get<WorkflowDispatchContext>(
			`wfctx:${workflowId}`,
		);
		if (context?.workItemId)
			await this.ctx.storage.put(delegatedWorkLeaseTerminalKey(context.runId), {
				workflowInstanceId: workflowId,
			});
		this.broadcastWorkflowFailure(workflowId, error);
		// Always leave a visible terminal row; transient redrives return earlier.
		const assistantText =
			options?.assistantText ?? turnFailureNoticeText(error);
		// Seal exhausted workflows now; stable sequencing deduplicates late events.
		await this.mirrorWorkflowFailure(workflowId, error, assistantText);
		await this.clearFanoutSlot(workflowId);
	},

	async settleWorkflowSuccess(
		this: RuntimeWorkflowHost,
		workflowId: string,
		result?: unknown,
	): Promise<void> {
		// Seal the cron execution stamp BEFORE clearing dispatch context, which
		// carries the identity of the exact persisted cron fire.
		const dispatchCtx = await this.ctx.storage
			.get<WorkflowDispatchContext>(`wfctx:${workflowId}`)
			.catch(() => undefined);
		if (dispatchCtx?.workItemId)
			await this.ctx.storage.put(
				delegatedWorkLeaseTerminalKey(dispatchCtx.runId),
				{ workflowInstanceId: workflowId },
			);
		if (dispatchCtx?.cron) {
			await this.stampCronExecution({
				phase: "finished",
				fireKey: dispatchCtx.cron.fireKey,
				cronName: dispatchCtx.cron.name,
				runId: dispatchCtx.runId,
				startedAt: dispatchCtx.cron.startedAtIso,
				finishedAt: new Date().toISOString(),
				status: "success",
				transitions: summarizeCronTurnTransitions(result),
			});
		}
		await this.clearWorkflowDispatch(workflowId, "terminal");
		await this.clearFanoutSlot(workflowId);
	},

	async reconcileChatWorkflowTerminal(
		this: RuntimeWorkflowHost,
		input: WorkflowTerminalPoll,
	): Promise<boolean> {
		return reconcileWorkflowOnce(
			this.workflowTerminalReconciliations,
			input.workflowInstanceId,
			() => this.reconcileChatWorkflowTerminalInner(input),
		);
	},

	async reconcileChatWorkflowTerminalInner(
		this: RuntimeWorkflowHost,
		input: WorkflowTerminalPoll,
	): Promise<boolean> {
		const key = `wfctx:${input.workflowInstanceId}`;
		const context = await this.ctx.storage.get<WorkflowDispatchContext>(key);
		if (!context) return false;

		let nativeStatus: InstanceStatus | undefined;
		try {
			nativeStatus = await this.getWorkflowStatus(
				"CHAT_TURN_WORKFLOW",
				input.workflowInstanceId,
			);
		} catch (e) {
			// The scheduler preserves this job for a fresh isolate when a reset
			// escapes. A reset isolate cannot reliably write the successor poll.
			if (isDurableObjectTurnResetError(e)) throw e;
			console.warn(
				`[isolate.workflow] terminal reconciliation status failed id=${input.workflowInstanceId}`,
				{ exception: exceptionTopology(e) },
			);
		}

		using _status = releaseOnExit(nativeStatus);
		const terminalError =
			nativeStatus?.error?.message ??
			context.latestAttemptError ??
			"workflow failed";
		const decision = decideWorkflowTerminalReconciliation(
			nativeStatus?.status,
			{
				errorIsTransientReset: isTransientWorkflowRedriveError(terminalError),
				redrivesRemaining:
					(context.redriveCount ?? 0) < WORKFLOW_TERMINAL_MAX_REDRIVES,
			},
		);
		if (decision.action === "complete") {
			await this.onWorkflowComplete(
				"CHAT_TURN_WORKFLOW",
				input.workflowInstanceId,
				nativeStatus?.output,
			);
			return true;
		}
		if (decision.action === "redrive") {
			// (b) DEPLOY-WINDOW DO RESETS: a deploy/OOM/storage reset retired the DO
			// mid-step (a cron fired into an active deploy). Re-drive rather than
			// seal `lastSuccess:false` — this is a runtime loss, not a turn failure.
			await this.redriveTransientWorkflow(key, context, input, terminalError);
			return false;
		}
		if (decision.action === "fail") {
			await this.settleWorkflowFailure(input.workflowInstanceId, terminalError);
			return true;
		}

		if (input.renewal) return false;
		const redriveCount = context.redriveCount ?? 0;
		// If the isolate reset after restart but before re-arming, this older
		// alarm still owns the first poll of the new series.
		const attempt =
			(input.redriveCount ?? 0) === redriveCount ? input.attempt + 1 : 0;
		if (attempt > WORKFLOW_TERMINAL_RECONCILE_MAX_POLLS) {
			console.warn(
				`[isolate.workflow] terminal reconciliation remains nonterminal id=${input.workflowInstanceId} status=${nativeStatus?.status ?? "lookup-failed"}; retaining dispatch context`,
			);
			return false;
		}
		await this.schedule(
			workflowTerminalReconcileDelaySeconds(attempt),
			"reconcileChatWorkflowTerminal",
			{
				workflowInstanceId: input.workflowInstanceId,
				attempt,
				redriveCount: redriveCount || undefined,
			},
			{ idempotent: true, retry: { maxAttempts: 3 } },
		);
		return false;
	},

	/**
	 * (b) DEPLOY-WINDOW DO RESETS: re-drive a native instance whose TERMINAL error
	 * was a transient runtime loss (deploy code-update reset, isolate OOM, storage
	 * reset) instead of sealing `lastSuccess:false`. Restarting the SAME tracked
	 * instance preserves its stable id + Cloudflare checkpoints; the idempotent
	 * `facet-turn` step re-runs on a fresh isolate and settles exactly-once
	 * (settled fast-path / dedup-keyed writes). Bounded by `redriveCount` so a run
	 * that resets on every attempt still terminalizes rather than looping. A
	 * restart that itself fails falls back to the honest failure seal.
	 */

	async redriveTransientWorkflow(
		this: RuntimeWorkflowHost,
		key: string,
		context: WorkflowDispatchContext,
		poll: WorkflowTerminalPoll,
		error: string,
	): Promise<void> {
		const { workflowInstanceId } = poll;
		const nextRedriveCount = (context.redriveCount ?? 0) + 1;
		if (
			await workflowRunIsTerminal(await this.getPlatformClient(), context.runId)
		) {
			await this.clearWorkflowDispatch(workflowInstanceId, "terminal");
			await this.clearFanoutSlot(workflowInstanceId);
			return;
		}
		const now = Date.now();
		const notBefore =
			context.redriveNotBefore ??
			now + turnRetryDelaySeconds(context.runId) * 1000;
		try {
			await this.assertChatTurnActive(context.runId);
		} catch (e) {
			if (isDurableObjectTurnResetError(e)) throw e;
			await this.settleWorkflowFailure(workflowInstanceId, error);
			return;
		}
		if (notBefore > now) {
			await this.ctx.storage.put<WorkflowDispatchContext>(key, {
				...context,
				redriveNotBefore: notBefore,
				latestAttemptError: error,
			});
			await this.schedule(
				Math.ceil((notBefore - now) / 1000),
				"reconcileChatWorkflowTerminal",
				{
					workflowInstanceId,
					attempt: poll.attempt + 1,
					redriveCount: poll.redriveCount,
				},
				{ idempotent: true, retry: { maxAttempts: 3 } },
			);
			return;
		}
		try {
			await this.ctx.storage.put<WorkflowDispatchContext>(key, {
				...context,
				redriveCount: nextRedriveCount,
				redriveNotBefore: undefined,
				latestAttemptError: error,
			});
			await this.recordWorkflowRetryOwnership(
				context,
				workflowRetryOwnershipPayload({
					operation: "workflow_redrive",
					redriveCount: nextRedriveCount,
					error,
					now: Date.now(),
				}),
			);
			await this.restartWorkflow(workflowInstanceId, { resetTracking: false });
			console.warn(
				`[isolate.workflow] re-drove transient-reset workflow id=${workflowInstanceId} redrive=${nextRedriveCount}/${WORKFLOW_TERMINAL_MAX_REDRIVES}: ${error}`,
			);
		} catch (e) {
			if (isDurableObjectTurnResetError(e)) throw e;
			// A restart that itself fails must not leave the run un-terminalized —
			// seal the honest failure so the kernel/Home sees a fast terminal.
			console.warn(
				`[isolate.workflow] transient-reset re-drive failed id=${workflowInstanceId}`,
				{ exception: exceptionTopology(e) },
			);
			await this.settleWorkflowFailure(workflowInstanceId, error);
			return;
		}
		// Re-arm terminal reconciliation to keep watching the re-driven instance.
		// Its natural onWorkflowComplete/onWorkflowError also settle it; this is
		// the poll safety net, mirroring the defer path's re-arm.
		await this.schedule(
			WORKFLOW_TERMINAL_RECONCILE_DELAY_SECONDS,
			"reconcileChatWorkflowTerminal",
			{ workflowInstanceId, attempt: 0, redriveCount: nextRedriveCount },
			{ idempotent: true, retry: { maxAttempts: 3 } },
		);
	},

	async mirrorWorkflowFailure(
		this: RuntimeWorkflowHost,
		workflowId: string,
		error: string,
		assistantText?: string,
	): Promise<void> {
		const ctx = await this.ctx.storage
			.get<WorkflowDispatchContext>(`wfctx:${workflowId}`)
			.catch(() => undefined);
		if (!ctx) return;
		const visibleAssistantText = assistantText?.trim();
		const assistant = visibleAssistantText
			? {
					role: "assistant" as const,
					content: visibleAssistantText,
					sessionKey: ctx.sessionKey,
					ts: Date.now(),
				}
			: undefined;
		if (!assistant) {
			// Preserve the existing terminal-without-commit signal: synchronous
			// run_tedi_turn waiters may stop as soon as the native failure settles.
			await this.clearWorkflowDispatch(workflowId, "terminal");
		}
		try {
			if (assistant) {
				await this.sessionHarness.appendTurn(
					ctx.sessionKey,
					assistant,
					deriveIdempotencyKey(ctx.runId, "assistant"),
				);
			}
			if (ctx.cron) {
				await this.stampCronExecution({
					phase: "finished",
					fireKey: ctx.cron.fireKey,
					cronName: ctx.cron.name,
					runId: ctx.runId,
					startedAt: ctx.cron.startedAtIso,
					finishedAt: new Date().toISOString(),
					status: "failure",
					error,
				});
			}
			await this.mirrorFailedTurn({
				sessionKey: ctx.sessionKey,
				runId: ctx.runId,
				traceId: ctx.traceId,
				user: {
					role: "user" as const,
					content: ctx.userText,
					sessionKey: ctx.sessionKey,
					ts: ctx.userTs,
				},
				...(assistant ? { assistant } : {}),
				error: `workflow errored before terminal: ${error}`,
			});
		} catch (err) {
			logTediRuntimeFailure(
				"tedi.runtime.workflow_terminal_mirror_failed",
				err,
			);
		} finally {
			// Keep the dispatch record present until any user-visible fallback is
			// committed. The synchronous run_tedi_turn waiter treats record removal
			// as terminal and would otherwise race past the assistant row.
			if (assistant) await this.clearWorkflowDispatch(workflowId, "terminal");
		}
	},
};
