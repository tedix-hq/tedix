import type {
	EnqueueHomeMessageInput,
	EnqueueHomeMessageOutput,
} from "@tedix/api-contract/schemas/kernel-runtime";
import type { CapnChatActions } from "./capn-chat-actions";

export type ChatEnqueueInput = Pick<
	EnqueueHomeMessageInput,
	| "conversationId"
	| "content"
	| "attachments"
	| "metadata"
	| "modelRef"
	| "delegateToTediId"
	| "startOfferedWorkflow"
> & { idempotencyKey: string };

/**
 * A Cap'n conversation capability is bound to the conversation that opened it.
 * The synthetic New state has no conversation yet, so it must never reuse a
 * capability from the previously selected thread while React is retiring that
 * lease in a passive effect.
 */
export function canUseBoundConversationCapability(
	conversationId: string | null,
	actions: CapnChatActions | null,
): actions is CapnChatActions {
	return conversationId !== null && actions !== null;
}

export function enqueueThroughCapability(
	capability: CapnChatActions,
	input: ChatEnqueueInput,
): Promise<EnqueueHomeMessageOutput> {
	return capability.enqueue(
		{
			content: input.content,
			attachments: input.attachments,
			metadata: input.metadata,
			modelRef: input.modelRef,
			delegateToTediId: input.delegateToTediId,
			startOfferedWorkflow: input.startOfferedWorkflow,
		},
		input.idempotencyKey,
	);
}
