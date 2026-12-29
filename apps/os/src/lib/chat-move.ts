import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { osApi } from "@/lib/api";
import { tediChatConversationId } from "@/lib/chat-tedi-conversations";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";

const movingChats = new Set<string>();

/**
 * True while a move of this chat runs. The chat disappears from its old
 * workspace first; the move then opens it at its new address, so the old
 * thread must not treat that disappearance as a delete.
 */
export function chatIsMoving(
	workspaceId: string,
	conversationId: string,
): boolean {
	return movingChats.has(`${workspaceId}:${conversationId}`);
}

/** Moves a chat, marking it as moving until the navigation that follows has run. */
export async function moveChat(
	input: Parameters<typeof osApi.osWorkspaces.conversations.move>[0],
) {
	const key = `${input.workspaceId}:${input.conversationId}`;
	movingChats.add(key);
	try {
		return await osApi.osWorkspaces.conversations.move(input);
	} finally {
		// Outlast the navigation, which runs in the caller's onSuccess.
		setTimeout(() => movingChats.delete(key), 5000);
	}
}

/** After a chat moved: refresh what lists it. */
export function useRefreshMovedChat() {
	const queryClient = useQueryClient();
	return () => {
		void queryClient.invalidateQueries({ queryKey: osQueryKeys.outputs() });
		void queryClient.invalidateQueries({
			queryKey: osQuery.workspaceUnread.recentChats.key(),
		});
	};
}

/** After a chat moved: refresh what lists it and open it where it now lives. */
export function useAfterChatMove() {
	const navigate = useNavigate();
	const refresh = useRefreshMovedChat();
	return (destination: { workspaceId: string; conversationId: string }) => {
		refresh();
		void navigate({
			to: "/chat",
			search: {
				conversation: tediChatConversationId(
					destination.workspaceId,
					destination.conversationId,
				),
			},
			replace: true,
		});
	};
}
