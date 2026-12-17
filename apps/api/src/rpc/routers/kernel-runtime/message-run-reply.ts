import { insertKernelRuntimeEvent } from "../kernel/kernel-event-writes";
import { offsetIso } from "../kernel/runtime-shared";
import { kernelPlanAssistantContent } from "../kernel/plan-dispatch";
import {
	EXPLICIT_DELEGATION_ACK,
	homeNarrationMetadata,
} from "../kernel/home-narration";
import type { KernelDelegateRunnerOutput } from "./delegation-runners";
import type { BaseContext } from "../../context";
import type { EnqueueHomeMessageOutput } from "@tedix/api-contract/schemas/kernel-runtime";
import type { ParsedHomeMessageInput } from "./message-input-checks";
import { settleMessageRun } from "./message-settlement";
import type { MessageRunPreparation } from "./message-run-admission";

export async function settleMessageRunReply(
	context: BaseContext,
	input: ParsedHomeMessageInput,
	{ scope, routing, message, governance, delegation }: MessageRunPreparation,
	delegatedRun: KernelDelegateRunnerOutput | null,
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
		pickedByPerson,
		userMessageId,
		assistantMessageId,
		childRunId,
		approvalRequestId,
	} = routing;
	const {
		homePlan,
		autoApprovedAttach,
		workstationDispatchNow,
		workstationChildRunId,
	} = governance;
	const { runtimeMetadata, delegationWorkOrder } = delegation;
	const delegationFailed = delegatedRun?.status === "failed";
	const outputStatus = delegationFailed
		? "failed"
		: workstationAttach
			? autoApprovedAttach
				? "queued"
				: "requires_approval"
			: input.delegateToTediId
				? "queued"
				: "needs_delegation";
	const hideDispatchAck = pickedByPerson && !delegationFailed;
	const assistantContent = delegationFailed
		? `I recorded this Home turn, but delegated execution failed: ${delegatedRun?.error ?? "unknown error"}`
		: workstationAttach
			? autoApprovedAttach
				? workstationDispatchNow
					? "Low-risk workstation attachment auto-approved and dispatched to the workstation-backed tedi — progress will stream into this work card."
					: "Low-risk workstation attachment: the dispatch policy auto-approved this workstation work order (explicit delegation to a running workstation adapter). It is queued for certified dispatch."
				: "I drafted a workstation attachment work order. It is not dispatched yet; the selected workstation adapter needs the certified attachment path with progress events, timeout semantics, and commit/ack."
			: input.delegateToTediId
				? hideDispatchAck
					? ""
					: EXPLICIT_DELEGATION_ACK
				: homePlan
					? kernelPlanAssistantContent(homePlan)
					: // Structurally unreachable: kernel-eligible turns (no
						// delegateToTediId, no homePlan) return above via the LLM
						// route. Deterministic honest fallback only — not a heuristic.
						"This turn was recorded in the Home thread.";
	const assistantChildRunId =
		delegatedRun?.childRunId ?? childRunId ?? workstationChildRunId;
	const assistantEvent = await insertKernelRuntimeEvent(context, {
		organizationId,
		kind: "message.completed",
		conversationId,
		runId,
		messageId: assistantMessageId,
		delegatedTediId: input.delegateToTediId,
		childRunId: assistantChildRunId ?? undefined,
		payload: {
			role: "assistant",
			content: assistantContent,
			channel: "home",
			metadata: {
				homeSubject: true,
				// The visible ack carries the same stamp as the hidden one.
				...(hideDispatchAck ||
				(assistantContent === EXPLICIT_DELEGATION_ACK &&
					typeof assistantChildRunId === "string")
					? homeNarrationMetadata("delegation_ack")
					: {}),
				approvalRequestId,
				delegatedTediId: input.delegateToTediId ?? null,
				childConversationId: delegatedRun?.childConversationId ?? null,
				childRunId: assistantChildRunId,
				delegationError: delegatedRun?.error ?? null,
				delegationWorkOrder,
				homePlan,
			},
		},
		runtimeMetadata: {
			...runtimeMetadata,
			childConversationId: delegatedRun?.childConversationId,
			delegationStatus: delegatedRun?.status,
			delegationError: delegatedRun?.error,
			delegationWorkOrder,
			homePlanId: homePlan?.id,
		},
		createdAt: assistantAt,
	});
	if (homePlan) {
		await insertKernelRuntimeEvent(context, {
			organizationId,
			kind: "decision.recorded",
			conversationId,
			runId,
			messageId: assistantMessageId,
			payload: {
				status: "proposed",
				action: "home.plan.proposed",
				homePlan,
				attentionRoutes: homePlan.attentionRoutes,
			},
			runtimeMetadata: {
				...runtimeMetadata,
				homePlanId: homePlan.id,
				source: homePlan.source,
			},
			createdAt: offsetIso(createdAt, 1.5),
		});
	}
	const terminalEvent = await insertKernelRuntimeEvent(context, {
		organizationId,
		kind: delegationFailed
			? "run.failed"
			: workstationAttach
				? autoApprovedAttach
					? "approval.resolved"
					: "approval.requested"
				: "run.completed",
		conversationId,
		runId,
		messageId: assistantMessageId,
		delegatedTediId: input.delegateToTediId,
		childRunId:
			delegatedRun?.childRunId ??
			childRunId ??
			workstationChildRunId ??
			undefined,
		payload: {
			status: outputStatus,
			approvalRequestId,
			inputMessageId: userMessageId,
			outputMessageId: assistantMessageId,
			childConversationId: delegatedRun?.childConversationId ?? null,
			childRunId:
				delegatedRun?.childRunId ?? childRunId ?? workstationChildRunId,
			error: delegatedRun?.error ?? null,
			delegationWorkOrder,
			homePlan,
		},
		runtimeMetadata: {
			...runtimeMetadata,
			childConversationId: delegatedRun?.childConversationId,
			delegationStatus: delegatedRun?.status,
			delegationError: delegatedRun?.error,
			delegationWorkOrder,
			homePlanId: homePlan?.id,
		},
		createdAt: completedAt,
	});
	return settleMessageRun(context, input, {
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
	});
}
