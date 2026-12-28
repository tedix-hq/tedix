import { admitPersonalRequest } from "../../../services/personal-request-authority";
import type { claimKernelExecutionPolicy } from "../../../kernel/runtime-submission-bridge";
import type { BaseContext } from "../../context";
import type { MessageScope, PreparedHomeMessage } from "./message-input-checks";
import type { MessageTargetRouting } from "./message-target-routing";
import type { MessageGovernance } from "./message-governance";
import type { MessageDirectDelegation } from "./message-direct-delegation";

export interface MessageRunPreparation {
	scope: MessageScope;
	routing: MessageTargetRouting;
	message: PreparedHomeMessage;
	governance: MessageGovernance;
	delegation: MessageDirectDelegation;
	claimedSubmission: Awaited<ReturnType<typeof claimKernelExecutionPolicy>>;
	enqueueStartedAtMs: number;
	markStep: (step: string) => void;
}

export function admitMessageRun(context: BaseContext, scope: MessageScope) {
	const { organizationId, runId, conversationId, createdAt } = scope;
	return admitPersonalRequest(context, {
		organizationId,
		runId,
		conversationId,
		createdAt,
	});
}

export function validateMessageRunCause({ priorCauseRead }: MessageGovernance) {
	if (!priorCauseRead.ok) throw priorCauseRead.error;
	return priorCauseRead.value;
}
