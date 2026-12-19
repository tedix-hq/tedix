import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import {
	recentWorkspaceChatRows,
	tediChatListRows,
} from "@/lib/chat-tedi-conversations";
import { osQuery } from "@/lib/os-query-options";
import { useTediProfiles } from "@/lib/use-tedi-names";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";

/** Sidebar rows: Tedi chats in the private workspace plus recent chats elsewhere. */
export function useChatListRows(
	personalWorkspace: { id: string; organizationId: string } | null,
) {
	const [tediConversations, setTediConversations] = useState<
		readonly ConversationSummary[]
	>([]);
	const tediProfiles = useTediProfiles();
	const tediRows = useMemo(
		() =>
			personalWorkspace
				? tediChatListRows(
						personalWorkspace.id,
						personalWorkspace.organizationId,
						tediConversations,
						tediProfiles,
					)
				: [],
		[personalWorkspace, tediConversations, tediProfiles],
	);
	// Chats the person took part in inside their other workspaces.
	const recentWorkspaceChats = useQuery({
		...osQuery.workspaceUnread.recentChats.queryOptions({ input: {} }),
		refetchInterval: 30_000,
	});
	const listRows = useMemo(
		() => [
			...tediRows,
			...recentWorkspaceChatRows(
				recentWorkspaceChats.data?.chats ?? [],
				personalWorkspace?.organizationId ?? "",
				personalWorkspace?.id,
				tediProfiles,
			),
		],
		[tediRows, recentWorkspaceChats.data, personalWorkspace, tediProfiles],
	);
	return { listRows, setTediConversations };
}
