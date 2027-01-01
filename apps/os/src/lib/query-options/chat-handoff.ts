import { queryOptions } from "@tanstack/react-query";
import { osQuery } from "@/lib/os-query-options";
import { readWorkspaceChatMessages } from "@/lib/workspace-chat-markdown";

/** Every message of one chat, read fresh each time the handoff dialog opens. */
export function chatHandoffMessagesQueryOptions(
	chat: { workspaceId: string; conversationId: string },
	nameOf: (id: string, kind: "person" | "tedi") => string,
) {
	return queryOptions({
		// The chat's own share key without a type, so its state query stays apart.
		queryKey: osQuery.osShares.shares.chats.get.key({ input: chat }),
		queryFn: () => readWorkspaceChatMessages(chat, nameOf),
		gcTime: 0,
		staleTime: Number.POSITIVE_INFINITY,
	});
}
