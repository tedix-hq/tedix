import { DecisionEnvelopeSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import {
	NATIVE_PROVIDER_APPROVAL_CLASS_ID,
	type NativeProviderApprovalMetadata,
	NativeProviderApprovalMetadataSchema,
	type NativeProviderApprovalProvider,
} from "@tedix/api-contract/schemas/work-attempt-steps";
import { stepText } from "./lane-step-text";

export interface ProviderApprovalInteractionPayload {
	workItemId: string;
	kind: "question";
	reason: string;
	subject: string;
	prompt: string;
	requestedFrom: { type: "user"; id: string };
	expiresAt: string;
	metadata: {
		decisionDeck: ReturnType<typeof DecisionEnvelopeSchema.parse>;
		nativeProviderApproval: NativeProviderApprovalMetadata;
	};
}

export function buildNativeProviderApprovalInteraction(params: {
	workItemId: string;
	attemptId: string;
	provider: NativeProviderApprovalProvider;
	providerRequestId: string;
	callbackToken: string;
	method: string;
	summary: string;
	targetUserId: string;
	expiresAt: string;
}): ProviderApprovalInteractionPayload {
	const summary =
		stepText(params.summary, 400) || `Provider request (${params.method})`;
	const method = stepText(params.method, 200) || "approval";
	const nativeProviderApproval = NativeProviderApprovalMetadataSchema.parse({
		version: 1,
		provider: params.provider,
		workItemId: params.workItemId,
		attemptId: params.attemptId,
		providerRequestId: params.providerRequestId,
		callbackToken: params.callbackToken,
		method,
		summary,
		expiresAt: params.expiresAt,
	});
	const decisionDeck = DecisionEnvelopeSchema.parse({
		version: 1,
		kind: "approval",
		classId: NATIVE_PROVIDER_APPROVAL_CLASS_ID,
		proposal: `Approve ${params.provider} request: ${summary}`.slice(0, 500),
		whyNow: `Live coding Attempt ${params.attemptId} is paused waiting on this exact provider callback.`,
		recommendation:
			"Review the requested command or file change before approving. Declining lets the agent continue without it.",
		reversibility: "one_way",
		tasteOrStrategy: false,
		protectedEffects: [],
		blastRadius: `Scoped to this single pending ${params.provider} callback on Attempt ${params.attemptId}.`,
		confidence: null,
		costOfWaiting:
			"The coding Attempt stays paused until this request is answered or expires.",
		expiresAt: params.expiresAt,
		reasoning: `${params.provider} requested approval via ${method}: ${summary}`,
		options: [
			{
				id: "approve",
				label: "Approve",
				intent: "approve",
				consequence:
					"Delivers approval to this exact live provider callback once.",
				cost: "Applies only to this single pending request.",
			},
			{
				id: "decline",
				label: "Decline",
				intent: "reject",
				consequence:
					"Declines this exact pending request; the agent continues without running it.",
				cost: "The requested action is not executed.",
			},
		],
	});
	return {
		workItemId: params.workItemId,
		kind: "question",
		reason: `A live ${params.provider} Attempt is paused and needs your approval to continue.`,
		subject: `Approve ${params.provider} action`.slice(0, 300),
		prompt: `${params.provider} (${method}) on Attempt ${params.attemptId} requested approval:\n\n${summary}`,
		requestedFrom: { type: "user", id: params.targetUserId },
		expiresAt: params.expiresAt,
		metadata: {
			decisionDeck,
			nativeProviderApproval,
		},
	};
}
