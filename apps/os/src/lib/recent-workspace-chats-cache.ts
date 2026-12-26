import type { QueryClient } from "@tanstack/react-query";
import { osQuery } from "@/lib/os-query-options";

/** Pages of chats past the newest ones; see use-older-chats.ts. */
const OLDER_CHATS = "older-chats";
export const olderChatsKey = () => [OLDER_CHATS] as const;
export const olderChatsQueryKey = (
	workspace: { id: string; organizationId?: string } | null,
	archived: boolean,
) => [
	OLDER_CHATS,
	"private",
	workspace?.organizationId,
	workspace?.id,
	archived,
];
export const olderWorkspaceChatsQueryKey = (privateWorkspaceId?: string) => [
	OLDER_CHATS,
	"others",
	privateWorkspaceId,
];

/**
 * Applies a change someone made in this tab to the older pages already read
 * from that workspace. `change` returns null for a row that leaves its list.
 */
export function changeOlderConversation<Row extends { id: string }>(
	queryClient: QueryClient,
	workspaceId: string,
	conversationId: string,
	change: (row: Row) => Row | null,
) {
	queryClient.setQueriesData<{ pages: Array<{ conversations: Row[] }> }>(
		{
			queryKey: olderChatsKey(),
			predicate: ({ queryKey }) =>
				queryKey[1] === "private" && queryKey[3] === workspaceId,
		},
		(data) =>
			data && {
				...data,
				pages: data.pages.map((page) => ({
					...page,
					conversations: page.conversations.flatMap((row) => {
						if (row.id !== conversationId) return [row];
						const next = change(row);
						return next ? [next] : [];
					}),
				})),
			},
	);
}

type OlderPages = {
	pages: Array<{
		conversations?: Array<{ id: string }>;
		chats?: Array<{ workspaceId: string; conversationId: string }>;
	}>;
};

function removeOlderChat(
	queryClient: QueryClient,
	workspaceId: string,
	conversationId: string,
) {
	for (const [queryKey, data] of queryClient.getQueriesData<OlderPages>({
		queryKey: olderChatsKey(),
	})) {
		if (!data || (queryKey[1] === "private" && queryKey[3] !== workspaceId))
			continue;
		queryClient.setQueryData(queryKey, {
			...data,
			pages: data.pages.map((page) => ({
				...page,
				...(page.conversations
					? {
							conversations: page.conversations.filter(
								(row) => row.id !== conversationId,
							),
						}
					: {}),
				...(page.chats
					? {
							chats: page.chats.filter(
								(chat) =>
									chat.workspaceId !== workspaceId ||
									chat.conversationId !== conversationId,
							),
						}
					: {}),
			})),
		});
	}
}

export function removeRecentWorkspaceChat(
	queryClient: QueryClient,
	workspaceId: string,
	conversationId: string,
) {
	removeOlderChat(queryClient, workspaceId, conversationId);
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
