import { osApi } from "@/lib/api";
import { privateChatWorkspaceId } from "@/lib/private-chat-workspace";
import {
	createQuickChatHome,
	QUICK_CHAT_HOME_LABEL,
} from "@/lib/quick-chat-home";
import { createWorkspaceChatClient } from "@/lib/workspace-chat-client";

const quickChatHome = createQuickChatHome({
	workspaceId: privateChatWorkspaceId,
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
