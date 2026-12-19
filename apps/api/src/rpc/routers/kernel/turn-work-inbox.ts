import { KERNEL_RUNTIME_BACKEND } from "../../../kernel/kernel-runtime-backend";
import type {
	KernelTurnWorkDeps,
	KernelTurnWorkInput,
} from "./turn-work-contracts";
import { emitProgress } from "./turn-work-progress";
import {
	matchInboxWake,
	matchInboxWakeDelivery,
} from "./turn-work-inbox-matching";
import { projectInboxWakeContent } from "./turn-work-inbox-projection";
import type { TediRunStatus } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import { homeRuntimeEventId } from "@tedix/api-contract/utils/runtime-events";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { transitionKernelRuntimeRunStatus } from "@tedix/db/queries/kernel-run-updates";
import { settleKernelSubmission } from "../../../kernel/runtime-submission-bridge";
import { nonNullRecord } from "./runtime-shared";

/**
 * Reconcile the runs named by an inbox alarm and settle its synthetic turn.
 * A stale alarm still completes quietly, without reaching the route planner.
 */
export async function runInboxWakeIntercept(
	deps: KernelTurnWorkDeps,
	input: KernelTurnWorkInput,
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
		runRowMetadata,
		runtimeMetadata,
	} = input;

	const inboxWake = matchInboxWake(runtimeMetadata);
	if (inboxWake && deps.reconcileInboxWakeRuns) {
		emitProgress(deps, "Reconciling delegated tasks");
		const reconciliation = await deps.reconcileInboxWakeRuns({
			organizationId,
			...inboxWake,
		});
		const { childRunIds: inboxChildRunIds } = inboxWake;
		const {
			runs: reconciledRuns,
			synthesisBranches = [],
			freshlySettledChildRunIds,
			canonicalDirectCompletionChildRunIds = new Set<string>(),
			heldChildRunIds = new Set<string>(),
		} = reconciliation;
		const { completedBranches, failedCount: freshFailedCount } =
			matchInboxWakeDelivery(reconciliation);
		const freshCompletedCount = completedBranches.length;
		const hasNewDelivery = freshCompletedCount > 0 || freshFailedCount > 0;

		const wakeProgress = deps.homeRunProgress({
			eventCount: reconciledRuns.length,
			status: "completed",
		});
		emitProgress(deps, "Finalizing");
		const wakeMeta = {
			...runRowMetadata,
			kernelInboxWake: {
				reconciledChildRunIds: inboxChildRunIds,
				canonicalDirectCompletionChildRunIds: [
					...canonicalDirectCompletionChildRunIds,
				],
				completedCount: freshCompletedCount,
				failedCount: freshFailedCount,
				// Audit: all child run IDs that were already delivered before this wake
				alreadyDeliveredChildRunIds: inboxChildRunIds.filter(
					(id) =>
						!freshlySettledChildRunIds.has(id) && !heldChildRunIds.has(id),
				),
				// The Kernel DO leaves these wake rows pending (see
				// acknowledgeInboxWakeReceipt): their direct parent is still open.
				heldChildRunIds: [...heldChildRunIds],
			},
		};
		await transitionKernelRuntimeRunStatus(deps.db, {
			id: runId,
			organizationId,
			fromStatus: "running",
			patch: {
				status: "completed",
				progressValue: wakeProgress.current,
				progressLabel: wakeProgress.label,
				progressDetail: wakeProgress.detail,
				completedAt,
				updatedAt: completedAt,
				metadata: wakeMeta,
			},
		});

		// When there is nothing new to deliver — direct children are already owned
		// by their canonical parent completion events, or every child was handled by
		// a prior reconcile — complete this wake turn quietly: ack the run and emit
		// run.completed but write no assistant message.
		if (!hasNewDelivery) {
			console.warn({
				component: "kernel.turn_work",
				event: "inbox_wake_no_new_delivery",
				inboxChildCount: inboxChildRunIds.length,
				reconciledCount: reconciledRuns.length,
			});
			await deps.insertKernelRuntimeEvent({
				organizationId,
				kind: "run.completed",
				conversationId,
				runId,
				payload: {
					status: "completed",
					approvalRequestId: null,
					inputMessageId: userMessageId,
					outputMessageId: assistantMessageId,
					childConversationId: null,
					childRunId: null,
					error: null,
					delegationError: null,
					delegationWorkOrder: null,
					homePlan,
					// Deterministic wake intercept — no route planner ran this turn.
					route: null,
				},
				runtimeMetadata: { ...runtimeMetadata, wakeNoOp: true },
				createdAt: completedAt,
			});
			// Exactly-once inline settle: this early return skips the shared settle
			// at the end of the turn, and an unsettled wake submission otherwise
			// stays `running` until the reconcile sweep — an operator-visible
			// phantom spinner (fail-soft inside the helper).
			await settleKernelSubmission(deps.db, {
				runId,
				organizationId,
				conversationId,
				outcome: "settled",
			});
			const wakeRun: HomeRun = {
				id: runId,
				organizationId,
				conversationId,
				status: "completed",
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
				metadata: wakeMeta,
				progress: wakeProgress,
			};
			return {
				idempotencyKey: runId,
				conversationId,
				status: "completed" as const,
				run: wakeRun,
				homePlan: undefined,
				// Sentinel: no assistant message written to the conversation.
				assistantMessage: {
					id: assistantMessageId,
					organizationId,
					conversationId,
					runId,
					role: "assistant" as const,
					status: "completed" as const,
					content: "",
					runtime: {
						backend: KERNEL_RUNTIME_BACKEND as typeof KERNEL_RUNTIME_BACKEND,
						metadata: {},
					},
					createdAt: completedAt,
					startedAt: completedAt,
					completedAt,
					metadata: {
						wakeNoOp: true,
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
				error: undefined,
			};
		}

		const convergedPlanParent = synthesisBranches[0]?.parentRunId ?? null;
		const convergedParentRow = convergedPlanParent
			? await getKernelRuntimeRun(deps.db, {
					id: convergedPlanParent,
					organizationId,
				})
			: undefined;
		const convergedParentMetadata = nonNullRecord(convergedParentRow?.metadata);
		const redriveInput = nonNullRecord(convergedParentMetadata?.redriveInput);
		const originalOperatorRequest =
			typeof redriveInput?.content === "string"
				? redriveInput.content.trim()
				: "";

		const wakeAssistantContent = await projectInboxWakeContent(
			deps,
			{
				organizationId,
				conversationId,
				runId: convergedPlanParent ?? runId,
				content: input.content,
			},
			{
				completedBranches,
				failedCount: freshFailedCount,
				originalOperatorRequest,
			},
		);

		const wakeAssistantEvent = await deps.insertKernelRuntimeEvent({
			...(convergedPlanParent
				? {
						id: homeRuntimeEventId({
							organizationId,
							kind: "message.completed",
							conversationId,
							runId: convergedPlanParent,
							suffix: "plan-convergence",
						}),
						messageId: `${convergedPlanParent}:plan-convergence:assistant`,
						runId: convergedPlanParent,
					}
				: { messageId: assistantMessageId, runId }),
			organizationId,
			kind: "message.completed",
			conversationId,
			payload: {
				role: "assistant",
				content: wakeAssistantContent,
				channel: "home",
				metadata: {
					...(convergedPlanParent
						? {
								homePlanConvergence: true,
								parentHomeRunId: convergedPlanParent,
								branchRunIds: synthesisBranches.map(
									(branch) => branch.childRunId,
								),
							}
						: {}),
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
		const deliveredAssistantMessageId =
			wakeAssistantEvent.messageId ?? assistantMessageId;
		if (convergedPlanParent) {
			const parentStatus: TediRunStatus = synthesisBranches.some(
				(branch) => branch.required && branch.status !== "completed",
			)
				? "failed"
				: "completed";
			await transitionKernelRuntimeRunStatus(deps.db, {
				id: convergedPlanParent,
				organizationId,
				fromStatus: "running",
				patch: {
					status: parentStatus,
					outputMessageId: deliveredAssistantMessageId,
					preview: wakeAssistantContent,
					progressValue: 100,
					progressLabel: parentStatus === "completed" ? "Complete" : "Failed",
					progressDetail: `${synthesisBranches.length} coordinated assignments converged`,
					completedAt,
					updatedAt: completedAt,
					metadata: {
						...convergedParentMetadata,
						homePlanConvergencePending: false,
						homePlanSynthesizedAt: wakeAssistantEvent.createdAt,
						homePlanSynthesisMessageId: deliveredAssistantMessageId,
						kernelInboxRunIds: synthesisBranches.map(
							(branch) => branch.childRunId,
						),
						source: "kernelRuntime.homePlanConvergence",
					},
				},
			});
		}
		await deps.insertKernelRuntimeEvent({
			organizationId,
			kind: "run.completed",
			conversationId,
			runId,
			payload: {
				status: "completed",
				approvalRequestId: null,
				inputMessageId: userMessageId,
				outputMessageId: deliveredAssistantMessageId,
				childConversationId: null,
				childRunId: null,
				error: null,
				delegationError: null,
				delegationWorkOrder: null,
				homePlan,
				// Deterministic wake intercept — no route planner ran this turn.
				route: null,
			},
			runtimeMetadata: { ...runtimeMetadata },
			createdAt: completedAt,
		});
		// Exactly-once inline settle — same rationale as the quiet no-op branch:
		// this early return never reaches the shared end-of-turn settle, and an
		// unsettled wake submission stays `running` until the reconcile sweep.
		await settleKernelSubmission(deps.db, {
			runId,
			organizationId,
			conversationId,
			outcome: "settled",
		});
		const wakeRun: HomeRun = {
			id: runId,
			organizationId,
			conversationId,
			status: "completed",
			inputMessageId: userMessageId,
			outputMessageId: deliveredAssistantMessageId,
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
			metadata: wakeMeta,
			progress: wakeProgress,
		};
		return {
			idempotencyKey: runId,
			conversationId,
			status: "completed" as const,
			run: wakeRun,
			homePlan: undefined,
			assistantMessage: {
				id: deliveredAssistantMessageId,
				organizationId,
				conversationId,
				runId: wakeAssistantEvent.runId ?? runId,
				role: "assistant" as const,
				status: "completed" as const,
				content: wakeAssistantContent,
				runtime: wakeAssistantEvent.runtime,
				createdAt: wakeAssistantEvent.createdAt,
				startedAt: wakeAssistantEvent.createdAt,
				completedAt,
				metadata: wakeAssistantEvent.payload,
			},
			error: undefined,
		};
	}
	return null;
}
