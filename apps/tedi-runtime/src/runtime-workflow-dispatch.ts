import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { cleanupComputerWorkflow } from "./computer-workflow-cleanup";
import { retainComputerForNativeExecutions } from "./computer-workflow-lease-retention";
import { computerWorkspaceScope } from "./computer-workspace-scope";
import { finishCronTask } from "./cron-pacing";
import { workflowDispatchDiagnostics } from "./durable-messages-send";
import { releaseOnExit } from "./rpc-lifetime";
import { logTediRuntimeFailure } from "./runtime-failure-log";
import type { RuntimeWorkflowHost } from "./runtime-workflow-host";
import { workflowRunIsTerminal } from "./workflow-run-liveness";
import {
	decideWorkflowStartReconciliation,
	WORKFLOW_START_WATCHDOG_DELAY_SECONDS,
	type WorkflowDispatchContext,
} from "./workflow-start-watchdog";
import { isMissingWorkflowInstanceError } from "./workflow-status";
import { armWorkflowTerminalReconciliation } from "./workflow-terminal-reconciliation";

export const runtimeWorkflowDispatch = {
	/** Persist workflow context so terminal callbacks can seal the exact run. */

	async recordWorkflowDispatch(
		this: RuntimeWorkflowHost,
		workflowInstanceId: string,
		ctx: {
			runId: string;
			traceId?: string;
			sessionKey: string;
			userText: string;
			userTs: number;
			workItemId?: string;
			runUntil?: number;
			/** Cron execution-stamp identity for cron-fired turns (see onCronFire). */
			cron?: WorkflowDispatchContext["cron"];
		},
	): Promise<boolean> {
		try {
			const key = `wfctx:${workflowInstanceId}`;
			const existing = await this.ctx.storage.get<WorkflowDispatchContext>(key);
			await this.ctx.storage.put<WorkflowDispatchContext>(key, {
				...ctx,
				admittedAt: existing?.admittedAt ?? Date.now(),
				startedAt: existing?.startedAt,
				restartCount: existing?.restartCount ?? 0,
				redriveCount: existing?.redriveCount,
				redriveNotBefore: existing?.redriveNotBefore,
				latestAttemptError: existing?.latestAttemptError,
				errorCallbackCount: existing?.errorCallbackCount,
			});
		} catch (e) {
			logTediRuntimeFailure("tedi.runtime.workflow_dispatch_record_failed", e);
			return false;
		}
		try {
			await this.schedule(
				WORKFLOW_START_WATCHDOG_DELAY_SECONDS,
				"reconcileChatWorkflowStart",
				{ workflowInstanceId, attempt: 0 },
				{ idempotent: true, retry: { maxAttempts: 3 } },
			);
		} catch (e) {
			// Dispatch still proceeds. The kernel's coarse stale-run reconciler remains
			// the final safety net if the local start watchdog could not be armed.
			logTediRuntimeFailure(
				"tedi.runtime.workflow_watchdog_schedule_failed",
				e,
			);
		}
		return true;
	},

	/**
	 * Durable cancel-before-admission fence for delegated chat workflows. A
	 * kernel cancel can reach this DO before the matching async inject has
	 * created its Workflow instance; a missing native instance is not proof of settlement. Keep the abort intent by
	 * stable run id so admission, the first workflow checkpoint, and final
	 * assistant settlement all observe the same winner across request races and
	 * DO restarts. This tombstone is intentionally retained: replaying a canceled
	 * idempotency key must never resurrect the turn.
	 */

	async recordWorkflowCancellation(
		this: RuntimeWorkflowHost,
		runId: string,
		reason?: string,
	): Promise<void> {
		await this.ctx.storage.put(`wfcancel:${runId}`, {
			runId,
			canceledAt: Date.now(),
			...(reason ? { reason } : {}),
		});
	},

	async isWorkflowRunCanceled(
		this: RuntimeWorkflowHost,
		runId: string,
	): Promise<boolean> {
		return Boolean(
			await this.ctx.storage.get(`wfcancel:${runId}`).catch(() => undefined),
		);
	},

	/** Called by ChatTurnWorkflow's first durable checkpoint. */

	async markChatWorkflowStarted(
		this: RuntimeWorkflowHost,
		workflowInstanceId: string,
		runId: string,
	): Promise<boolean> {
		if (await this.isWorkflowRunCanceled(runId)) {
			await this.clearWorkflowDispatch(workflowInstanceId, "cancelled");
			return false;
		}
		const key = `wfctx:${workflowInstanceId}`;
		const existing = await this.ctx.storage.get<WorkflowDispatchContext>(key);
		if (!existing || existing.runId !== runId) return true;
		if (!existing.startedAt) {
			await this.ctx.storage.put<WorkflowDispatchContext>(key, {
				...existing,
				startedAt: Date.now(),
			});
		}
		// A checkpoint retry after a reset must arm the poll even if startedAt
		// already committed. The scheduler deduplicates the pending poll.
		await armWorkflowTerminalReconciliation(
			workflowInstanceId,
			this.schedule.bind(this),
		);
		return true;
	},

	/**
	 * Reconcile the narrow admission gap where runWorkflow() returned an id but
	 * the Workflow never reached its first checkpoint. Restarting the same
	 * tracked instance preserves its stable id and Cloudflare checkpoints; the
	 * bounded counter prevents an infinite poison-run loop.
	 */

	async reconcileChatWorkflowStart(
		this: RuntimeWorkflowHost,
		input: {
			workflowInstanceId: string;
			attempt: number;
		},
	): Promise<void> {
		const key = `wfctx:${input.workflowInstanceId}`;
		const context = await this.ctx.storage
			.get<WorkflowDispatchContext>(key)
			.catch(() => undefined);
		if (!context || context.startedAt) return;
		if (
			await workflowRunIsTerminal(await this.getPlatformClient(), context.runId)
		) {
			await this.clearWorkflowDispatch(input.workflowInstanceId, "terminal");
			await this.clearFanoutSlot(input.workflowInstanceId);
			return;
		}

		let status = "unknown";
		let instanceMissing = false;
		try {
			const observation = await this.getWorkflowStatus(
				"CHAT_TURN_WORKFLOW",
				input.workflowInstanceId,
			);
			using _status = releaseOnExit(observation);
			status = observation.status;
		} catch (e) {
			instanceMissing = isMissingWorkflowInstanceError(e);
			console.warn(
				`[isolate.workflow] start watchdog status failed id=${input.workflowInstanceId}`,
				{
					exception: exceptionTopology(e),
					statusLookup: instanceMissing ? "not_found" : "lookup_failed",
				},
			);
		}

		const decision = decideWorkflowStartReconciliation({ context, status });
		if (decision.action === "ignore") return;
		if (decision.action === "fail") {
			await this.mirrorWorkflowFailure(
				input.workflowInstanceId,
				decision.reason,
			);
			return;
		}

		await this.ctx.storage.put<WorkflowDispatchContext>(key, {
			...context,
			restartCount: decision.nextRestartCount,
		});
		// Restart needs an existing instance. A missing one was never created,
		// so start it from the admitted journal under the same id.
		const admitted = instanceMissing
			? await this.ctx.storage
					.get<{
						params: Parameters<
							RuntimeWorkflowHost["dispatchAdmittedChatWorkflow"]
						>[1];
						id: string;
					}>(`runtime-admission-workflow:${context.runId}`)
					.catch(() => undefined)
			: undefined;
		try {
			await this.assertChatTurnActive(context.runId);
			if (admitted?.id === input.workflowInstanceId) {
				await this.dispatchAdmittedChatWorkflow(
					"CHAT_TURN_WORKFLOW",
					admitted.params,
					{
						id: input.workflowInstanceId,
						agentBinding: "TEDI_AGENT",
						reconfirmStarted: true,
					},
				);
				console.warn(
					`[isolate.workflow] started missing workflow id=${input.workflowInstanceId} attempt=${decision.nextRestartCount}`,
				);
			} else {
				await this.restartWorkflow(input.workflowInstanceId, {
					resetTracking: false,
				});
				console.warn(
					`[isolate.workflow] restarted unstarted workflow id=${input.workflowInstanceId} attempt=${decision.nextRestartCount} priorStatus=${status}`,
				);
			}
		} catch (e) {
			console.warn(
				`[isolate.workflow] start watchdog restart failed id=${input.workflowInstanceId}`,
				{
					exception: exceptionTopology(e),
					...(admitted ? workflowDispatchDiagnostics(e) : {}),
				},
			);
		}
		await this.schedule(
			WORKFLOW_START_WATCHDOG_DELAY_SECONDS * 2 ** decision.nextRestartCount,
			"reconcileChatWorkflowStart",
			{
				workflowInstanceId: input.workflowInstanceId,
				attempt: decision.nextRestartCount,
			},
			{ idempotent: true, retry: { maxAttempts: 3 } },
		);
	},

	async clearWorkflowDispatch(
		this: RuntimeWorkflowHost,
		workflowInstanceId: string,
		imageCleanup?: "terminal" | "cancelled",
	): Promise<void> {
		const context = await this.ctx.storage.get<WorkflowDispatchContext>(
			`wfctx:${workflowInstanceId}`,
		);
		if (imageCleanup && context?.cron) {
			// Persist terminal spacing before cleanup can delete its only identity.
			await finishCronTask(
				this.ctx.storage,
				context.cron.name,
				workflowInstanceId,
				Date.now(),
			);
		}
		await cleanupComputerWorkflow(this.ctx.storage, workflowInstanceId, {
			scope: computerWorkspaceScope,
			computer: (scope) => this.computerEnvironment(scope, null),
			hasActiveCode: async (scope, environment) => {
				if (
					context?.workItemId &&
					(await retainComputerForNativeExecutions(
						this.ctx.storage,
						{
							workItemId: context.workItemId,
							runId: context.runId,
							leaseId: environment.leaseId,
						},
						{
							canceled: await this.isWorkflowRunCanceled(context.runId),
							cancel: async (record) =>
								this.unknownRecord(
									await this.cancelWorkstationJobTool(
										{ ...record.environment, jobId: record.executionId },
										null,
									),
								) ?? {},
						},
					))
				)
					return true;
				const id = `${this.computerWorkspace(scope).id}:${environment.leaseId}`;
				if (!(await this.computerCodeRouting.isRegistered(id))) return false;
				const runtime = await this.getDurableCodemodeRuntime({
					...scope,
					environment,
				});
				return (await runtime.executions()).some(
					(e) => e.status === "running" || e.status === "paused",
				);
			},
			defer: () =>
				this.schedule(
					60,
					"reconcileChatWorkflowTerminal",
					{ workflowInstanceId, attempt: 0 },
					{ idempotent: false, retry: { maxAttempts: 3 } },
				),
		});
		if (
			imageCleanup &&
			context &&
			!(await this.ctx.storage.get(`wfctx:${workflowInstanceId}`))
		) {
			await this.cleanupChatWorkflowImages({
				workflowInstanceId,
				runId: context.runId,
				intent: imageCleanup,
			});
		}
	},
};
