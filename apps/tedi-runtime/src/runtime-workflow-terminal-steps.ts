import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import {
	isDurableObjectTurnResetError,
	isTransientWorkflowRedriveError,
} from "./durable-object-recovery";
import { turnRetryDelaySeconds } from "./facet-turn-admission";
import { releaseOnExit } from "./rpc-lifetime";
import type {
	RuntimeWorkflowHost,
	WorkflowTerminalPoll,
} from "./runtime-workflow-host";
import { workflowRunIsTerminal } from "./workflow-run-liveness";
import type { WorkflowDispatchContext } from "./workflow-start-watchdog";
import {
	decideWorkflowTerminalReconciliation,
	WORKFLOW_TERMINAL_MAX_REDRIVES,
	WORKFLOW_TERMINAL_RECONCILE_DELAY_SECONDS,
	WORKFLOW_TERMINAL_RECONCILE_MAX_POLLS,
	workflowRetryOwnershipPayload,
	workflowTerminalReconcileDelaySeconds,
} from "./workflow-terminal-reconciliation";

const LONG_TURN_WATCH_GRACE_MS = 10 * 60_000;

export async function reconcileChatWorkflowTerminalInner(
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
	const decision = decideWorkflowTerminalReconciliation(nativeStatus?.status, {
		errorIsTransientReset: isTransientWorkflowRedriveError(terminalError),
		redrivesRemaining:
			(context.redriveCount ?? 0) < WORKFLOW_TERMINAL_MAX_REDRIVES,
	});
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
	if (
		attempt > WORKFLOW_TERMINAL_RECONCILE_MAX_POLLS &&
		// Keep watching a long turn until shortly after its own end.
		Date.now() >= (context.runUntil ?? 0) + LONG_TURN_WATCH_GRACE_MS
	) {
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
}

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
export async function redriveTransientWorkflow(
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
}
