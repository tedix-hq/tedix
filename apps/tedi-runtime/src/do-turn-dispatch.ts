import type { TediRuntimeEvent } from "@tedix/api-contract/schemas/cognitive-runtime";
import { buildTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import type { WorkflowDispatchContext } from "./workflow-start-watchdog";

export function workflowRetryIdentity(state: {
	tediId?: string | null;
	slug?: string | null;
}) {
	const { tediId, slug } = state;
	if (!tediId) return null;
	return { tediId, tediRef: slug || tediId };
}

export function buildWorkflowRetryEvent(input: {
	id: string;
	tediId: string;
	tediRef: string;
	context: Pick<WorkflowDispatchContext, "sessionKey" | "runId">;
	payload: Record<string, unknown>;
	createdAt: string;
}): TediRuntimeEvent {
	return {
		id: input.id,
		tediId: input.tediId,
		conversationId: buildTediConversationId({
			tediRef: input.tediRef,
			sessionKey: input.context.sessionKey,
		}),
		runId: input.context.runId,
		kind: "step.retry",
		payload: input.payload,
		runtime: { backend: "cloudflare-agents" },
		createdAt: input.createdAt,
	};
}
