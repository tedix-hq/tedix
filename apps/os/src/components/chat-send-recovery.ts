import { EnqueueHomeMessageInputSchema } from "@tedix/api-contract/schemas/kernel-runtime";
import type { ChatTransportActions } from "@/lib/use-chat-transport";

export type RecoverableChatSend = Parameters<
	ChatTransportActions["enqueueMessage"]
>[0] & {
	conversationId: string;
	draftContent: string;
};
export const FIRST_SEND_PENDING_MS = 15_000;
export const RECOVERED_SEND_NOTICE =
	"Confirmation is taking longer than expected. Check status or retry the saved message.";

export function readRecoverableChatSend(
	key: string,
): RecoverableChatSend | null {
	try {
		const requests = JSON.parse(window.localStorage.getItem(key) ?? "[]");
		const value = Array.isArray(requests) ? requests.at(-1) : null;
		if (
			!value ||
			typeof value.draftContent !== "string" ||
			typeof value.conversationId !== "string" ||
			typeof value.idempotencyKey !== "string" ||
			!EnqueueHomeMessageInputSchema.safeParse(value).success
		)
			return null;
		return value;
	} catch {
		return null;
	}
}

export function saveRecoverableChatSend(
	key: string,
	request: RecoverableChatSend | null,
	settledKey?: string,
) {
	try {
		if (request) {
			window.localStorage.setItem(key, JSON.stringify([request]));
			return;
		}

		const stored = JSON.parse(window.localStorage.getItem(key) ?? "[]");
		const requests = Array.isArray(stored)
			? stored.filter((candidate) => candidate?.idempotencyKey !== settledKey)
			: [];
		if (requests.length)
			window.localStorage.setItem(key, JSON.stringify(requests));
		else window.localStorage.removeItem(key);
	} catch {
		// Storage denial must not prevent sending or confirming a durable turn.
	}
}
