import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import {
	recentWorkspaceChatRows,
	tediChatListRows,
} from "@/lib/chat-tedi-conversations";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import { osQuery } from "@/lib/os-query-options";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";

/** Sidebar rows: Tedi chats in the private workspace plus recent chats elsewhere. */
export function useChatListRows(
	personalWorkspace: { id: string; organizationId: string } | null,
) {
	const [tediConversations, setTediConversations] =
		useState<readonly ConversationSummary[]>();
	const tediRows = useMemo(
		() =>
			personalWorkspace && tediConversations
				? tediChatListRows(
						personalWorkspace.id,
						personalWorkspace.organizationId,
						tediConversations,
					)
				: [],
		[personalWorkspace, tediConversations],
	);
	// Chats the person took part in inside their other workspaces.
	const recentWorkspaceChats = useQuery({
		...osQuery.workspaceUnread.recentChats.queryOptions({ input: {} }),
		meta: LIVE_QUERY_META,
	});
	const listRows = useMemo(
		() => [
			...tediRows,
			...recentWorkspaceChatRows(
				recentWorkspaceChats.data?.chats ?? [],
				personalWorkspace?.organizationId ?? "",
				personalWorkspace?.id,
			),
		],
		[tediRows, recentWorkspaceChats.data, personalWorkspace],
	);
	// An initial empty socket snapshot says nothing about saved conversations.
	const pending =
		recentWorkspaceChats.isPending ||
		(personalWorkspace !== null && !tediConversations);
	return { listRows, pending, setTediConversations };
}
