import { KERNEL_RUNTIME_BACKEND } from "../../../kernel/kernel-runtime-backend";
import type { TediRunStatus } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import { recordWorkstationAttachKernelTraceBundle } from "../kernel/workstation-attach";
import { homeRunProgress } from "../kernel/runtime-shared";
import { generateAndPersistHomeConversationTitle } from "../kernel/conversation-title";
import {
	kernelRunStatusToSubmissionOutcome,
	settleKernelSubmission,
} from "../../../kernel/runtime-submission-bridge";
import type { KernelDelegateRunnerOutput } from "./delegation-runners";
import type { BaseContext } from "../../context";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import type {
	EnqueueHomeMessageOutput,
	KernelRuntimeEvent,
} from "@tedix/api-contract/schemas/kernel-runtime";
import type {
	MessageScope,
	ParsedHomeMessageInput,
	PreparedHomeMessage,
} from "./message-input-checks";
import type { MessageTargetRouting } from "./message-target-routing";
import type { MessageGovernance } from "./message-governance";
import type { MessageDirectDelegation } from "./message-direct-delegation";

export async function settleMessageRun(
	context: BaseContext,
	input: ParsedHomeMessageInput,
	{
		scope,
		routing,
		message,
		governance,
		delegation,
		delegatedRun,
		delegationFailed,
		outputStatus,
		assistantContent,
		assistantEvent,
		terminalEvent,
	}: {
		scope: MessageScope;
		routing: MessageTargetRouting;
		message: PreparedHomeMessage;
		governance: MessageGovernance;
		delegation: MessageDirectDelegation;
		delegatedRun: KernelDelegateRunnerOutput | null;
		delegationFailed: boolean;
		outputStatus: EnqueueHomeMessageOutput["status"];
		assistantContent: string;
		assistantEvent: KernelRuntimeEvent;
		terminalEvent: KernelRuntimeEvent;
	},
): Promise<EnqueueHomeMessageOutput> {
	const {
		organizationId,
		conversationId,
		runId,
		createdAt,
		assistantAt,
		completedAt,
	} = scope;
	const {
		workstationAttach,
		userMessageId,
		assistantMessageId,
		childRunId,
		approvalRequestId,
	} = routing;
	const { turnContent } = message;
	const {
		homePlan,
		dispatchPolicy,
		autoApprovedAttach,
		workstationDispatchNow,
		workstationChildRunId,
	} = governance;
	const { delegationWorkItemId, runtimeMetadata, delegationWorkOrder } =
		delegation;
	// Conversation auto-title: this branch (explicit delegateToTediId /
	// workstation attach / home-plan) bypasses runKernelTurnWork entirely
	// and settles its own terminal event above, so it must dispatch the
	// SAME title generation runKernelTurnWork's settle path does —
	// otherwise a conversation whose FIRST turn happens to delegate
	// (e.g. `tedix tedi <target> ask "..."`) could never title itself.
	// Skipped on delegationFailed (no productive exchange to summarize);
	// unconditional on approval status, mirroring turn-work.ts (a
	// requires_approval turn still gets a real first-exchange title).
	if (!delegationFailed) {
		const titleWork = generateAndPersistHomeConversationTitle(context, {
			organizationId,
			conversationId,
			runId,
			userContent: turnContent,
			assistantContent,
		});
		if (context.waitUntil) {
			context.waitUntil(titleWork);
		} else {
			await titleWork;
		}
	}
	if (workstationAttach && input.delegateToTediId && workstationChildRunId) {
		const traceWork = recordWorkstationAttachKernelTraceBundle(context, {
			approvalRequestId,
			assistantContent,
			assistantEvent,
			autoApprovedAttach,
			childRunId: workstationChildRunId,
			completedAt,
			conversationId,
			delegatedTediId: input.delegateToTediId,
			dispatchPolicy: dispatchPolicy
				? (dispatchPolicy as unknown as Record<string, unknown>)
				: null,
			organizationId,
			runId,
			startedAt: createdAt,
			terminalEvent,
			workItemId: delegationWorkItemId,
			workstationDispatchNow,
		});
		if (context.waitUntil) {
			context.waitUntil(traceWork);
		} else {
			await traceWork;
		}
	}

	// Durable submission ledger: settle the plan-path run exactly-once in-band.
	// Normal kernel turns settle in turn-work.ts; delegation/workstation runs
	// stay in-flight (queued/requires_approval) and are settled by reconciliation
	// or a later turn. Plan-producing turns complete immediately (status="completed"
	// or "failed") but were admitted by persistKernelTurnStart above and bypassed
	// turn-work entirely, leaving the submission stuck at "running" until the
	// kernel-do reconciliation sweep. settleKernelSubmission is idempotent
	// (exactly-once conditional UPDATE) so a late reconciliation sweep is safe.
	// Fail-soft: a ledger error MUST NOT break the turn.
	{
		const planRunStatus: TediRunStatus = delegationFailed
			? "failed"
			: workstationAttach || input.delegateToTediId
				? "queued"
				: "completed";
		const planSubmissionOutcome =
			kernelRunStatusToSubmissionOutcome(planRunStatus);
		if (planSubmissionOutcome) {
			const planSettle = settleKernelSubmission(context.db, {
				runId,
				organizationId,
				conversationId,
				outcome: planSubmissionOutcome,
			}).catch(() => {});
			if (context.waitUntil) {
				context.waitUntil(planSettle);
			} else {
				await planSettle;
			}
		}
	}
	const run: HomeRun = {
		id: runId,
		organizationId,
		conversationId,
		status: delegationFailed
			? "failed"
			: workstationAttach
				? autoApprovedAttach
					? "queued"
					: "requires_approval"
				: input.delegateToTediId
					? "queued"
					: "completed",
		inputMessageId: userMessageId,
		outputMessageId: assistantMessageId,
		delegatedTediId: input.delegateToTediId ?? null,
		childRunId: delegatedRun?.childRunId ?? childRunId ?? workstationChildRunId,
		runtime: {
			backend: KERNEL_RUNTIME_BACKEND,
			externalId: runId,
			metadata: {
				...runtimeMetadata,
				childConversationId: delegatedRun?.childConversationId,
				delegationStatus: delegatedRun?.status,
				delegationError: delegatedRun?.error,
				delegationWorkOrder,
				homePlanId: homePlan?.id,
				...(delegationWorkItemId
					? {
							workItemId: delegationWorkItemId,
						}
					: {}),
			},
		},
		startedAt: createdAt,
		completedAt: workstationAttach ? null : completedAt,
		createdAt,
		updatedAt: workstationAttach ? assistantAt : completedAt,
		metadata: {
			source: "kernelRuntime.enqueueMessage",
			contentLength: turnContent.length,
			attachmentCount: input.attachments?.length ?? 0,
			idempotencyKey: runId,
			approvalRequestId,
			childConversationId: delegatedRun?.childConversationId,
			delegationStatus: delegatedRun?.status,
			delegationError: delegatedRun?.error,
			delegationWorkOrder,
			...(delegationWorkItemId
				? {
						workItemId: delegationWorkItemId,
					}
				: {}),
			homePlan,
			// Kernel-eligible turns returned above — delegation/plan paths
			// never produce a kernel route.
			kernelRoute: null,
			kernelEvidence: null,
			homeDispatchPolicy: dispatchPolicy,
		},
		progress: homeRunProgress({
			eventCount: 0,
			status: delegationFailed
				? "failed"
				: workstationAttach
					? autoApprovedAttach
						? "queued"
						: "requires_approval"
					: input.delegateToTediId
						? "queued"
						: "completed",
		}),
	};
	return {
		idempotencyKey: runId,
		conversationId,
		status: outputStatus,
		run,
		homePlan: homePlan ?? undefined,
		assistantMessage: {
			id: assistantMessageId,
			organizationId,
			conversationId,
			runId,
			role: "assistant",
			status: "completed",
			content: assistantContent,
			runtime: assistantEvent.runtime,
			createdAt: assistantEvent.createdAt,
			startedAt: assistantEvent.createdAt,
			completedAt: run.completedAt,
			metadata: assistantEvent.payload,
		},
		error: delegatedRun?.error,
	};
}
