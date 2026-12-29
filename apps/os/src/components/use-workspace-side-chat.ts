import { useState } from "react";
import { tediChatConversationId } from "@/lib/chat-tedi-conversations";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";
import { useChatPersonalWorkspace } from "./use-chat-personal-workspace";
import { useChatSideChat } from "./use-chat-side-chat";

/** The private side chats of a workspace conversation, as panel tabs or a sheet. */
export function useWorkspaceSideChat({
	workspaceId,
	conversationId,
	conversations,
}: {
	workspaceId: string | null;
	conversationId: string | null;
	/** The chats of this workspace, which may be the private one itself. */
	conversations: readonly ConversationSummary[];
}) {
	const { personalWorkspace, openPrivateWorkspace } = useChatPersonalWorkspace({
		needsFreshChat: false,
		enabled: conversationId !== null,
	});
	// An open side chat brings the private workspace's list along.
	const [privateChats, setPrivateChats] =
		useState<readonly ConversationSummary[]>();
	const {
		sideChat: session,
		tabs,
		sessions,
		sideOpen,
		setSideOpen,
		request,
		startSideChat,
		show,
		close,
		created,
	} = useChatSideChat({
		activeConversationId:
			workspaceId && conversationId
				? tediChatConversationId(workspaceId, conversationId)
				: null,
		openPrivateWorkspace,
		workspaceId: personalWorkspace?.id,
		conversations:
			personalWorkspace && personalWorkspace.id === workspaceId
				? conversations
				: privateChats,
	});
	const newSideChat = startSideChat && (() => void startSideChat.start(""));
	const latest = session ?? sessions[0];
	return {
		session,
		tabs,
		closed: sessions.filter((item) => !tabs.includes(item)),
		open: session !== undefined && sideOpen,
		setOpen: setSideOpen,
		/** Counts each time a side chat was asked for. */
		request,
		show,
		close,
		startSideChat,
		newSideChat,
		/** The side chat this conversation has, or an empty new one. */
		openSideChat: latest ? () => show(latest.id) : newSideChat,
		/** What the sheet and the panel need to show the side chat. */
		body: {
			sessions,
			show,
			onCreated: created,
			onConversations: setPrivateChats,
			onOpenChange: setSideOpen,
			onReturn: (text: string) =>
				Boolean(session?.appendToParent?.(`Side chat conclusion:\n${text}`)),
		},
	};
}
