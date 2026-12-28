/**
 * New /chat conversations run on the person's private workspace, over the
 * workspace chat connection, instead of the Home queue. In the /chat list and
 * URL such a conversation is `ws:{workspaceId}:{conversationId}`; older Home
 * conversations keep their `home:os:…` ids and their own path.
 */
import type { HomeConversation } from "@tedix/api-contract/schemas/kernel-conversations";
import type { WorkspaceRecentChat } from "@tedix/api-contract/schemas/workspace-unread";
import type { ChatStateFields } from "./chat-state";
import type { ConversationSummary } from "./workspace-chat-protocol";

const TEDI_CHAT_ID = /^ws:([0-9a-f-]{36}):([A-Za-z0-9_-]{1,48})$/i;

export function tediChatConversationId(
	workspaceId: string,
	conversationId: string,
): string {
	return `ws:${workspaceId}:${conversationId}`;
}

export function parseTediChatConversationId(
	value: string | null | undefined,
): { workspaceId: string; conversationId: string } | null {
	const match = value ? TEDI_CHAT_ID.exec(value) : null;
	return match?.[1] && match[2]
		? { workspaceId: match[1], conversationId: match[2] }
		: null;
}

export type TediChatListRow = HomeConversation &
	ChatStateFields & {
		workspaceId: string;
		tediId?: string | null;
		workspaceName?: string;
		sideChatParentId?: string;
		importedSideChat?: true;
		/** A turn in it is still working. */
		running?: boolean;
		/** Requests in it that wait for the person. */
		pendingApprovals?: number;
	};

/**
 * The private workspace's conversations as rows of the /chat list. Runs an agent
 * started are left out: they are not the person's chats.
 */
export function tediChatListRows(
	workspaceId: string,
	organizationId: string,
	conversations: readonly ConversationSummary[],
): TediChatListRow[] {
	return conversations.flatMap((conversation) =>
		!conversation.startedBy
			? [
					{
						id: tediChatConversationId(workspaceId, conversation.id),
						organizationId,
						workspaceId,
						title: conversation.title,
						status: conversation.archivedAt ? "archived" : "active",
						pinnedAt: conversation.pinnedAt,
						sideChatParentId: conversation.sideChatParentId,
						importedSideChat: conversation.importedSideChat,
						createdAt: conversation.updatedAt,
						updatedAt: conversation.lastTurnAt ?? conversation.updatedAt,
						lastMessageAt: conversation.lastTurnAt,
						running: conversation.running,
						pendingApprovals: conversation.pendingApprovals,
						tediId: conversation.tediId,
						settledAt: conversation.settledAt,
						snoozedUntil: conversation.snoozedUntil,
						unreadAt: conversation.unreadAt,
					},
				]
			: [],
	);
}

/**
 * Chats the person took part in inside other workspaces, as /chat list rows.
 * They open in /chat over that workspace's chat connection. The private
 * workspace's own rows come live from its connection, so it is left out.
 */
export function recentWorkspaceChatRows(
	chats: readonly WorkspaceRecentChat[],
	organizationId: string,
	liveWorkspaceId: string | null | undefined,
): TediChatListRow[] {
	return chats.flatMap((chat) => {
		const id = tediChatConversationId(chat.workspaceId, chat.conversationId);
		if (
			chat.workspaceId === liveWorkspaceId ||
			!parseTediChatConversationId(id)
		)
			return [];
		return [
			{
				id,
				organizationId,
				title: chat.title,
				status: "active" as const,
				pinnedAt: chat.pinnedAt,
				createdAt: chat.lastMessageAt,
				updatedAt: chat.lastMessageAt,
				lastMessageAt: chat.lastMessageAt,
				workspaceId: chat.workspaceId,
				workspaceName: chat.workspaceName,
				tediId: chat.tediId,
				settledAt: chat.settledAt,
				snoozedUntil: chat.snoozedUntil,
				unreadAt: chat.unreadAt,
			},
		];
	});
}
