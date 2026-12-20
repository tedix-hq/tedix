import { deriveIdempotencyKey } from "@tedix/tedi-session/session-turns";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { workflowDispatchAfterErrorCallback } from "./chat-workflow-callback-helpers";
import { cronSuppressionReason } from "./cron-budget-control";
import { summarizeCronTurnTransitions } from "./cron-execution-stamps";
import { delegatedWorkLeaseTerminalKey } from "./delegated-work-lease-keys";
import { isTransientWorkflowRedriveError } from "./durable-object-recovery";
import { isTerminalFailureWorkflowResult } from "./runtime-error-settlement";
import { logTediRuntimeFailure } from "./runtime-failure-log";
import type {
	RuntimeWorkflowHost,
	WorkflowTerminalPoll,
} from "./runtime-workflow-host";
import {
	reconcileChatWorkflowTerminalInner,
	redriveTransientWorkflow,
} from "./runtime-workflow-terminal-steps";
import { workflowRunIsTerminal } from "./workflow-run-liveness";
import type { WorkflowDispatchContext } from "./workflow-start-watchdog";
import {
	reconcileWorkflowOnce,
	turnFailureNoticeText,
	WORKFLOW_TERMINAL_MAX_REDRIVES,
	workflowRetryOwnershipPayload,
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
			await this.ctx.storage.put<WorkflowDispatchContext>(
				key,
				workflowDispatchAfterErrorCallback(dispatchCtx, error),
			);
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

	reconcileChatWorkflowTerminalInner,
	redriveTransientWorkflow,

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
