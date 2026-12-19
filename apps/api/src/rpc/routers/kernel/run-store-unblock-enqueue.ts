import { createRouterClient } from "@orpc/server";
import type { BaseContext } from "../../orpc";
import type { KernelChildEnqueue } from "./delegation-enqueue";
import { delegationSessionKey } from "./runtime-shared";

/**
 * Use the cognitive-runtime enqueue procedure when the unblock watcher
 * dispatches a child, with the same idempotency and session key as delegation.
 */
export function kernelUnblockEnqueue(context: BaseContext): KernelChildEnqueue {
	return async (input) => {
		const { enqueueMessageRoute } =
			await import("../cognitive-runtime/enqueue-message");
		const enqueue = createRouterClient(enqueueMessageRoute, { context });
		const result = await enqueue({
			tediId: input.delegateToTediId,
			content: input.content,
			conversationId: delegationSessionKey(input.childClientRequestId),
			idempotencyKey: input.childClientRequestId,
			metadata: { ...input.metadata, dispatchMode: "async" },
		});
		return {
			childRunId: result.runId ?? null,
			childConversationId: result.conversationId ?? null,
			error: result.error ?? null,
			status: result.status ?? null,
		};
	};
}
