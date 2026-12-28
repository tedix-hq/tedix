import { deriveHkdfHmacKey, hmacSha256 } from "@tedix/worker-kit/crypto";
import type { MachineToolRequester } from "./machine-change-records";

/** A workspace chat as one of its people sees it. */
export function workspaceChatName(chat: {
	workspaceId: string;
	/** The person's sign-in id. */
	userId: string;
	conversationId: string;
	sharedOnly?: boolean;
}) {
	// Tabs opened with machine access must not be reachable through a tab-only grant.
	if (chat.sharedOnly)
		return JSON.stringify([
			"shared-tab",
			chat.workspaceId,
			chat.userId,
			chat.conversationId,
		]);
	return JSON.stringify([chat.workspaceId, chat.userId, chat.conversationId]);
}

/**
 * The key a chat's browser_tab calls carry. Tedix Desktop gives a tab only to
 * calls with the key of the chat it belongs to, and lists that chat's tabs for
 * it. So the key is made with a secret: the ids of a chat are known to others.
 */
export async function browserChatKey(
	env: Pick<CloudflareEnv, "SECRETS_MASTER_KEY">,
	input: {
		orgId: string;
		requester: MachineToolRequester;
		/** The person the tedi acts for, by Tedix user id. */
		personId: string | undefined;
		kind: "workspace" | "direct";
		chat: string;
	},
): Promise<string> {
	const mac = await hmacSha256(
		await deriveHkdfHmacKey(env.SECRETS_MASTER_KEY, "tedix-browser-chat:v1"),
		JSON.stringify([
			input.orgId,
			input.requester.type,
			input.requester.id,
			input.personId,
			input.kind,
			input.chat,
		]),
	);
	return Array.from(mac, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
