import { osApi } from "@/lib/api";
import {
	createQuickChatHome,
	QUICK_CHAT_HOME_LABEL,
} from "@/lib/quick-chat-home";
import { createWorkspaceChatClient } from "@/lib/workspace-chat-client";

let privateWorkspace: Promise<string> | null = null;

async function openPrivateWorkspace(): Promise<string> {
	const { workspace } = await osApi.osWorkspaces.workspaces.personal({
		create: true,
		defaultChats: true,
	});
	if (workspace?.visibility !== "private" || !workspace.ownerUserId)
		throw new Error("A private Chats workspace is required.");
	return workspace.id;
}

const quickChatHome = createQuickChatHome({
	workspaceId() {
		privateWorkspace ??= openPrivateWorkspace().catch((error: unknown) => {
			privateWorkspace = null;
			throw error;
		});
		return privateWorkspace;
	},
	createClient: createWorkspaceChatClient,
	readOlderMessages: async (conversationId) =>
		(await osApi.kernelRuntime.readMessages({ conversationId, limit: 100 }))
			.messages,
});

export function quickChatHomeOptions(
	authority: { permissions?: readonly string[] } | undefined,
) {
	return authority?.permissions?.includes("os:run") === true
		? { home: { label: QUICK_CHAT_HOME_LABEL, ...quickChatHome } }
		: {};
}
