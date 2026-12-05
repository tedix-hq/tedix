import type { QueryClient } from "@tanstack/react-query";
import { osQuery } from "@/lib/os-query-options";

export function removeRecentWorkspaceChat(
	queryClient: QueryClient,
	workspaceId: string,
	conversationId: string,
) {
	const query = osQuery.workspaceUnread.recentChats.queryOptions({ input: {} });
	const data = queryClient.getQueryData(query.queryKey);
	if (!data) return;

	const chats = data.chats.filter(
		(chat) =>
			chat.workspaceId !== workspaceId ||
			chat.conversationId !== conversationId,
	);
	if (chats.length === data.chats.length) return;

	// A refresh started before the delete can still have the old index.
	void queryClient.cancelQueries({ queryKey: query.queryKey, exact: true });
	queryClient.setQueryData(query.queryKey, { ...data, chats });
}
