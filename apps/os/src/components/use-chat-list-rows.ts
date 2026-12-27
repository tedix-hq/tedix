import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { useOlderChats } from "@/components/use-older-chats";
import { useGoneSideChatParents } from "@/components/use-gone-side-chat-parents";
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
	const [includeArchived, setIncludeArchived] = useState(false);
	const older = useOlderChats(
		personalWorkspace,
		tediConversations ?? [],
		recentWorkspaceChats.data?.chats ?? [],
		includeArchived,
	);
	const newestRows = useMemo(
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
	// A live row wins over the same chat read with an older page.
	const listed = new Set(newestRows.map((row) => row.id));
	const listRows = [
		...newestRows,
		...older.rows.filter((row) => !listed.has(row.id)),
	];
	// A side chat is reached from its parent; without one it is listed itself.
	const goneParents = useGoneSideChatParents(listRows);
	// An initial empty socket snapshot says nothing about saved conversations.
	const pending =
		recentWorkspaceChats.isPending ||
		(personalWorkspace !== null && !tediConversations);
	return {
		tediConversations,
		listRows: listRows.filter(
			(row) => !row.sideChatParentId || goneParents.has(row.sideChatParentId),
		),
		pending,
		setTediConversations,
		older,
		setIncludeArchived,
	};
}
