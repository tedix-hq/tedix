import { insertKernelRuntimeEvent } from "../kernel/kernel-event-writes";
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
	const { organizationId, conversationId, runId, assistantAt, completedAt } =
		scope;
	const {
		workstationAttach,
		pickedByPerson,
		userMessageId,
		assistantMessageId,
		childRunId,
		approvalRequestId,
	} = routing;
	const { autoApprovedAttach, workstationDispatchNow, workstationChildRunId } =
		governance;
	const { runtimeMetadata, delegationWorkOrder } = delegation;
	const delegationFailed = delegatedRun?.status === "failed";
	const outputStatus = delegationFailed
		? "failed"
		: workstationAttach
			? autoApprovedAttach
				? "queued"
				: "requires_approval"
			: "queued";
	const hideDispatchAck = pickedByPerson && !delegationFailed;
	const assistantContent = delegationFailed
		? `I recorded this Home turn, but delegated execution failed: ${delegatedRun?.error ?? "unknown error"}`
		: workstationAttach
			? autoApprovedAttach
				? workstationDispatchNow
					? "Low-risk workstation attachment auto-approved and dispatched to the workstation-backed tedi — progress will stream into this work card."
					: "Low-risk workstation attachment: the dispatch policy auto-approved this workstation work order (explicit delegation to a running workstation adapter). It is queued for certified dispatch."
				: "I drafted a workstation attachment work order. It is not dispatched yet; the selected workstation adapter needs the certified attachment path with progress events, timeout semantics, and commit/ack."
			: hideDispatchAck
				? ""
				: EXPLICIT_DELEGATION_ACK;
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
				homePlan: null,
			},
		},
		runtimeMetadata: {
			...runtimeMetadata,
			childConversationId: delegatedRun?.childConversationId,
			delegationStatus: delegatedRun?.status,
			delegationError: delegatedRun?.error,
			delegationWorkOrder,
		},
		createdAt: assistantAt,
	});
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
			homePlan: null,
		},
		runtimeMetadata: {
			...runtimeMetadata,
			childConversationId: delegatedRun?.childConversationId,
			delegationStatus: delegatedRun?.status,
			delegationError: delegatedRun?.error,
			delegationWorkOrder,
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
