import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { ErrorCodes, createError } from "../../orpc";
import { resolveApprovalTtlHours } from "@tedix/api-contract/utils/kernel-write-approval";
import { isStartedByPerson } from "../kernel/conversation-origin";
import { insertKernelRuntimeEvent } from "../kernel/kernel-event-writes";
import { persistKernelTurnStart } from "../kernel/run-store";
import { normalizeHomeRunRecord } from "../kernel/run-store-normalization";
import { ensureWorkstationAttachApprovalRequest } from "../kernel/workstation-attach";
import { homeRunProgress } from "../kernel/runtime-shared";
import { resolveApprovalRequest } from "@tedix/db/queries/approvals/resolve";
import { homeRuntimeEventId } from "@tedix/api-contract/utils/runtime-events";
import type { BaseContext } from "../../context";
import type {
	ParsedHomeMessageInput,
	PreparedHomeMessage,
} from "./message-input-checks";
import {
	type MessageRunPreparation,
	validateMessageRunCause,
} from "./message-run-admission";

export async function persistMessageRunStart(
	context: BaseContext,
	input: ParsedHomeMessageInput,
	{
		scope,
		routing,
		message,
		governance,
		delegation,
		claimedSubmission,
	}: MessageRunPreparation,
	{
		promptTokenBudget,
		rankingBudgetMs,
	}: Pick<
		PreparedHomeMessage["metadata"],
		"promptTokenBudget" | "rankingBudgetMs"
	>,
) {
	const {
		organizationId,
		conversationId,
		runId,
		kernelRequestId,
		createdAt,
		assistantAt,
		completedAt,
	} = scope;
	const {
		chatModelRef,
		tediChatModelRef,
		isolateDelegation,
		workstationAttach,
		pickedByPerson,
		userMessageId,
		assistantMessageId,
		childRunId,
		approvalRequestId,
	} = routing;
	const {
		startOfferedWorkflow,
		turnContent,
		attachments,
		turnMetadata,
		kernelCorrection,
	} = message;
	const {
		homePlan,
		governancePolicy,
		sessionWriteAllowlist,
		kernelEligible,
		dispatchPolicy,
		autoApprovedAttach,
	} = governance;
	const {
		delegationWorkItemId,
		runtimeMetadata,
		delegationWorkOrder,
		initialRunStatus,
		directedKernelRoute,
	} = delegation;
	// Shared run-row metadata; `kernelRoute`/`kernelEvidence` are added at the
	// use sites (null at insert time, kernel results in the completion
	// patch).
	const runRowMetadata = {
		source: "kernelRuntime.enqueueMessage",
		...(kernelRequestId ? { kernelRequestId } : {}),
		...(typeof promptTokenBudget === "number" &&
		Number.isFinite(promptTokenBudget)
			? { promptTokenBudget }
			: {}),
		...(typeof rankingBudgetMs === "number" && Number.isFinite(rankingBudgetMs)
			? { rankingBudgetMs }
			: {}),
		contentLength: turnContent.length,
		attachmentCount: attachments?.length ?? 0,
		idempotencyKey: runId,
		executionPolicy: input.executionPolicy,
		approvalRequestId,
		childConversationId: isolateDelegation ? "agent:main:main" : null,
		childRunId,
		...(pickedByPerson ? { pickedByPerson } : {}),
		// The model the picked tedi answers on; a retry reads it from here.
		...(pickedByPerson && tediChatModelRef
			? { modelRef: tediChatModelRef }
			: {}),
		...(delegationWorkItemId
			? {
					workItemId: delegationWorkItemId,
				}
			: {}),
		delegatedTediId: input.delegateToTediId ?? null,
		delegationWorkOrder,
		homePlan,
		homeDispatchPolicy: dispatchPolicy,
		...(kernelCorrection
			? {
					kernelCorrection,
				}
			: {}),
		// Re-drive stamp: the request-context input needed to RE-RUN this
		// routing turn if the org KernelDO is evicted before it routes (the
		// inline turn is wrap-or-lose). reconcileStaleSubmissions →
		// decideKernelRedrive reads this to re-schedule runPlannerStep for a
		// provably pre-side-effect crash. EXCLUDES runRowMetadata itself (no
		// recursion); runRowMetadata is reconstructed from the row at re-drive.
		redriveInput: {
			startOfferedWorkflow,
			executionPolicy: input.executionPolicy,
			attachments,
			organizationId,
			conversationId,
			runId,
			userMessageId,
			assistantMessageId,
			content: turnContent,
			...(chatModelRef ? { modelRef: chatModelRef } : {}),
			descopeUserId: context.descopeUserId ?? context.user?.sub,
			...(isStartedByPerson(context) ? { startedByPerson: true as const } : {}),
			...(context.externalAgentPrincipalId
				? { externalAgentPrincipalId: context.externalAgentPrincipalId }
				: {}),
			createdAt,
			assistantAt,
			completedAt,
			approvalRequestId,
			delegationWorkOrder,
			homePlan,
			runtimeMetadata,
			governancePolicy,
			sessionWriteAllowlist,
		},
	};
	{
		const priorCause = validateMessageRunCause(governance);
		// `message.received`, its cause-bound `run.started`, the run row and
		// the conversation-index bump land in ONE D1 batch; the submission
		// ledger admit reuses the claim above. Event order and ids are the
		// ones the former sequential inserts produced.
		const opened = await persistKernelTurnStart(context, {
			priorCause,
			submission: claimedSubmission,
			events: [
				{
					organizationId,
					kind: "message.received",
					conversationId,
					runId,
					messageId: userMessageId,
					delegatedTediId: input.delegateToTediId,
					childRunId: childRunId ?? undefined,
					payload: {
						role: "user",
						content: turnContent,
						attachments,
						channel: "home",
						metadata: turnMetadata,
					},
					runtimeMetadata,
					createdAt,
				},
				{
					organizationId,
					kind: "run.started",
					conversationId,
					runId,
					messageId: userMessageId,
					delegatedTediId: input.delegateToTediId,
					childRunId: childRunId ?? undefined,
					payload: {
						status: workstationAttach
							? autoApprovedAttach
								? "queued"
								: "requires_approval"
							: input.delegateToTediId
								? "queued"
								: "needs_delegation",
						inputMessageId: userMessageId,
					},
					runtimeMetadata,
					createdAt,
				},
			],
			run: {
				id: runId,
				organizationId,
				conversationId,
				status: initialRunStatus,
				inputMessageId: userMessageId,
				outputMessageId: assistantMessageId,
				delegatedTediId: input.delegateToTediId,
				childRunId: childRunId ?? undefined,
				childConversationId: isolateDelegation ? "agent:main:main" : null,
				progress: homeRunProgress({
					eventCount: 0,
					status: initialRunStatus,
				}),
				metadata: {
					...runRowMetadata,
					kernelRoute: directedKernelRoute,
					kernelEvidence: null,
				},
				runtimeMetadata,
				startedAt: createdAt,
				completedAt:
					input.delegateToTediId || workstationAttach || kernelEligible
						? null
						: completedAt,
				createdAt,
				updatedAt:
					input.delegateToTediId || workstationAttach || kernelEligible
						? createdAt
						: completedAt,
			},
		});
		// Routing retries share a run key. Only the first durable receipt may
		// schedule inference; a simultaneous tap observes the same run.
		if (
			typeof input.metadata?.retriedFromRunId === "string" &&
			!opened.inserted
		) {
			const existing = await getKernelRuntimeRun(context.db, {
				id: runId,
				organizationId,
			});
			if (!existing)
				throw createError(
					ErrorCodes.CONFLICT,
					"Retry run is not available yet",
				);
			const run = normalizeHomeRunRecord(existing);
			return {
				existingReply: {
					idempotencyKey: runId,
					conversationId,
					status:
						run.status === "running"
							? ("queued" as const)
							: run.status === "canceled"
								? ("failed" as const)
								: run.status,
					run,
				},
				runRowMetadata,
			};
		}
		if (kernelCorrection) {
			await insertKernelRuntimeEvent(context, {
				id: homeRuntimeEventId({
					organizationId,
					kind: "decision.recorded",
					conversationId,
					runId,
					suffix: "kernel-route-correction",
				}),
				organizationId,
				kind: "decision.recorded",
				conversationId,
				runId,
				payload: kernelCorrection,
				runtimeMetadata: {
					source: "kernelRuntime.enqueueMessage",
					signal: "kernel.route_corrected",
					priorRunId: kernelCorrection.priorRunId,
					priorRunFound: kernelCorrection.priorRunFound,
				},
				createdAt,
			});
		}
		if (
			workstationAttach &&
			input.delegateToTediId &&
			approvalRequestId &&
			delegationWorkOrder
		) {
			await ensureWorkstationAttachApprovalRequest(context, {
				approvalRequestId,
				content: turnContent,
				conversationId,
				createdAt,
				delegateToTediId: input.delegateToTediId,
				organizationId,
				runId,
				workOrder: delegationWorkOrder,
				ttlHours: resolveApprovalTtlHours(governancePolicy),
			});
			if (autoApprovedAttach) {
				// Policy auto-approval: the approval ROW is still created above
				// (full audit trail), then resolved by the dispatch policy instead
				// of a human click. Only updates while status="pending", so an
				// already-resolved (idempotent re-enqueue) approval is untouched.
				await resolveApprovalRequest(context.db, approvalRequestId, {
					status: "approved",
					resolvedBy: "home-dispatch-policy",
					resolution: `auto-approved (low risk): ${dispatchPolicy?.reasons.join("; ") ?? "policy conditions met"}`,
				});
			}
		}
	}
	return { runRowMetadata };
}
