import { KERNEL_RUNTIME_BACKEND } from "../../../kernel/kernel-runtime-backend";
import type {
	KernelTurnWorkDeps,
	KernelTurnWorkInput,
} from "./turn-work-contracts";
import { emitProgress } from "./turn-work-progress";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import { transitionKernelRuntimeRunStatus } from "@tedix/db/queries/kernel-run-updates";
import { readPendingWorkflowHint } from "@tedix/db/queries/kernel-run-lookups";
import { toJsonRecord } from "@tedix/db/utils/json";
import type { WorkflowDispatchResult } from "./workflow-confirm";

export function recordOrNull(value: unknown): Record<string, unknown> | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return null;
	}
	return value as Record<string, unknown>;
}

/**
 * Settle a turn that an intercept answered without the route planner: one
 * guarded run patch, the assistant message, and the terminal event.
 */
async function settleInterceptedTurn(
	deps: KernelTurnWorkDeps,
	input: KernelTurnWorkInput,
	outcome: {
		content: string;
		status: "completed" | "failed";
		returnStatus: "completed" | "failed";
		metadata: Record<string, unknown>;
		error: string | null;
	},
) {
	const {
		organizationId,
		conversationId,
		runId,
		userMessageId,
		assistantMessageId,
		createdAt,
		assistantAt,
		completedAt,
		homePlan,
		runtimeMetadata,
	} = input;
	const progress = deps.homeRunProgress({
		eventCount: 0,
		status: outcome.status,
	});
	emitProgress(deps, "Finalizing");
	await transitionKernelRuntimeRunStatus(deps.db, {
		id: runId,
		organizationId,
		fromStatus: "running",
		patch: {
			status: outcome.status,
			progressValue: progress.current,
			progressLabel: progress.label,
			progressDetail: progress.detail,
			completedAt,
			updatedAt: completedAt,
			metadata: toJsonRecord(outcome.metadata),
		},
	});
	const assistantEvent = await deps.insertKernelRuntimeEvent({
		organizationId,
		kind: "message.completed",
		conversationId,
		runId,
		messageId: assistantMessageId,
		payload: {
			role: "assistant",
			content: outcome.content,
			channel: "home",
			metadata: {
				homeSubject: true,
				approvalRequestId: null,
				delegatedTediId: null,
				childConversationId: null,
				childRunId: null,
				delegationError: null,
				delegationWorkOrder: null,
				homePlan,
			},
		},
		runtimeMetadata: { ...runtimeMetadata },
		createdAt: assistantAt,
	});
	await deps.insertKernelRuntimeEvent({
		organizationId,
		kind: "run.completed",
		conversationId,
		runId,
		messageId: assistantMessageId,
		payload: {
			status: outcome.status,
			approvalRequestId: null,
			inputMessageId: userMessageId,
			outputMessageId: assistantMessageId,
			childConversationId: null,
			childRunId: null,
			error: outcome.error,
			delegationError: null,
			delegationWorkOrder: null,
			homePlan,
			// Deterministic intercept: no route planner ran this turn.
			route: null,
		},
		runtimeMetadata: { ...runtimeMetadata },
		createdAt: completedAt,
	});
	const run: import("@tedix/api-contract/schemas/kernel-runs").HomeRun = {
		id: runId,
		organizationId,
		conversationId,
		status: outcome.status,
		inputMessageId: userMessageId,
		outputMessageId: assistantMessageId,
		delegatedTediId: null,
		childRunId: null,
		runtime: {
			backend: KERNEL_RUNTIME_BACKEND,
			externalId: runId,
			metadata: { ...runtimeMetadata },
		},
		startedAt: createdAt,
		completedAt,
		createdAt,
		updatedAt: completedAt,
		metadata: outcome.metadata,
		progress,
	};
	return {
		idempotencyKey: runId,
		conversationId,
		status: outcome.returnStatus,
		run,
		homePlan: undefined,
		assistantMessage: {
			id: assistantMessageId,
			organizationId,
			conversationId,
			runId,
			role: "assistant" as const,
			status: "completed" as const,
			content: outcome.content,
			runtime: assistantEvent.runtime,
			createdAt: assistantEvent.createdAt,
			startedAt: assistantEvent.createdAt,
			completedAt,
			metadata: assistantEvent.payload,
		},
		error: undefined,
	};
}

/**
 * Workflow confirm→dispatch intercept. When this turn carries the Start
 * button of the workflow Home offered in its previous reply, starts that
 * workflow and settles this run. The text of the message is never read.
 * Returns `null` when the intercept does not apply, so the caller falls
 * through to normal kernel planning.
 */
export async function runWorkflowConfirmIntercept(
	deps: KernelTurnWorkDeps,
	input: KernelTurnWorkInput,
) {
	const { organizationId, conversationId, runId, runRowMetadata } = input;

	// ── Workflow confirm→dispatch intercept ────────────────────────────────────
	// When the person pressed Start on a workflow offer and the most recent
	// completed prior run in this conversation still offers that workflow,
	// start it now. A stale or mismatched button goes to normal planning.
	//
	// Fail-soft at every gate: missing dep → fall through; read fails → fall
	// through; dispatch fails → normal error reply (never a crash).
	//
	// No double-dispatch: this turn's run row carries `kernelWorkflowConfirm`
	// metadata but no `kernelRoute.run_workflow`, so it shadows the original
	// pending route as the most-recent run — a second press reads this run
	// first and finds no pending hint. A re-enqueue of the
	// same runId also can't re-fire: the patch below moves the run off `running`,
	// and the read excludes the current run by id.
	if (input.startOfferedWorkflow && deps.dispatchWorkflowConfirm) {
		const pendingHint = await readPendingWorkflowHint(deps.db, {
			organizationId,
			conversationId,
			excludeRunId: runId,
		});
		if (pendingHint && pendingHint === input.startOfferedWorkflow) {
			emitProgress(deps, `Starting ${pendingHint} workflow`);
			let dispatchResult: WorkflowDispatchResult | null = null;
			try {
				dispatchResult = await deps.dispatchWorkflowConfirm({
					organizationId,
					conversationId,
					homeRunId: runId,
					workflowSlug: pendingHint,
				});
			} catch (error) {
				console.warn({
					component: "kernel.turn_work",
					event: "workflow_confirm_dispatch_failed",
					error: safeExceptionTopology(error),
				});
				dispatchResult = {
					workflowRunId: "",
					status: "failed",
					error: deps.errorMessage(error).slice(0, 200),
				};
			}
			if (dispatchResult) {
				const workflowOk = dispatchResult.status === "dispatched";
				const workflowContent = workflowOk
					? `Started — workflow \`${pendingHint}\` is running (run id: ${dispatchResult.workflowRunId}).`
					: `Couldn't start the \`${pendingHint}\` workflow${dispatchResult.error ? `: ${dispatchResult.error}` : "."}`;
				const workflowStatus: "completed" | "failed" = workflowOk
					? "completed"
					: "failed";
				const workflowMeta = {
					...runRowMetadata,
					kernelWorkflowConfirm: {
						workflowSlug: pendingHint,
						workflowRunId: dispatchResult.workflowRunId || null,
						workflowTediId: dispatchResult.workflowTediId ?? null,
						status: dispatchResult.status,
						...(dispatchResult.error
							? { error: dispatchResult.error.slice(0, 200) }
							: {}),
					},
				};
				return settleInterceptedTurn(deps, input, {
					content: workflowContent,
					status: workflowStatus,
					returnStatus: workflowOk ? "completed" : "failed",
					metadata: workflowMeta,
					error: workflowOk
						? null
						: (dispatchResult.error ?? "workflow dispatch failed"),
				});
			}
		}
	}
	return null;
}
