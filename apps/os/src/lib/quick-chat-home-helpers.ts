import type { HomeMessage } from "@tedix/api-contract/schemas/kernel-conversations";
import type { HomeRunDetail } from "@tedix/api-contract/schemas/kernel-runs";
import type {
	EnqueueHomeMessageInput,
	EnqueueHomeMessageOutput,
} from "@tedix/api-contract/schemas/kernel-runtime";
import type { RuntimeStreamReadOutput } from "@tedix/api-contract/schemas/runtime-submissions";

export const QUICK_CHAT_HOME_LABEL = "Home";

export interface QuickChatHomeDeps {
	enqueueMessage(
		input: EnqueueHomeMessageInput,
		options: { signal?: AbortSignal },
	): Promise<EnqueueHomeMessageOutput>;
	readRun(
		input: { runId: string },
		options?: { signal?: AbortSignal },
	): Promise<{ run: HomeRunDetail }>;
	readMessages(input: {
		conversationId: string;
		limit: number;
	}): Promise<{ messages: HomeMessage[] }>;
	randomUuid(): string;
	sleep(ms: number, signal?: AbortSignal): Promise<void>;
	now(): number;
	/** Run events by offset; with it, answers stream. */
	readRunEvents?(
		input: {
			runId: string;
			offset: number;
			waitMs: number;
			limit: number;
		},
		options?: { signal?: AbortSignal },
	): Promise<RuntimeStreamReadOutput>;
}

/** Give the widget its own Home thread, which Chat lists like any other. */
export function homeConversationId(widgetConversationId: string): string {
	return `home:os:${widgetConversationId}`;
}

export function homeChatConversationPath(conversationId: string): string {
	return `/chat?conversation=${encodeURIComponent(conversationId)}`;
}

export function homeApprovalRequiredMessage(conversationId: string): string {
	return `Home is waiting for your approval. [Open this conversation in Chat](${homeChatConversationPath(conversationId)}) to review it.`;
}
