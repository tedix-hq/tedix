import { type ActionChat, useChatActions } from "@/components/chat-actions";
import { useCommonChatActions } from "@/components/chat-common-actions";
import { pinnedConversationPatch } from "@/components/chat-conversation-optimistic";
import {
	conversationTitle,
	isFixedConversation,
	isPinned,
	saveConversationMarkdown,
} from "@/components/chat-conversations";
import {
	changeConversation,
	conversationMutationCallbacks,
} from "@/components/chat-sidebar-mutations";
import type { ConversationAction } from "@/components/conversation-list-row";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import {
	parseTediChatConversationId,
	type TediChatListRow,
} from "@/lib/chat-tedi-conversations";
import { errorMessage } from "@/lib/orpc-error";
import { removeRecentWorkspaceChat } from "@/lib/recent-workspace-chats-cache";
import { refreshUnread } from "@/lib/workspace-unread";
import { DownloadSimple } from "@phosphor-icons/react";
import type { HomeConversation } from "@tedix/api-contract/schemas/kernel-conversations";
import { useMutation, useQueryClient } from "@tanstack/react-query";

export function useConversationActions({
	activeConversationId,
	onSelect,
	workspaceId,
	personalWorkspace,
	showArchived,
	showAutomated,
	normalizedSearch,
	activeAutomatedId,
	extras,
}: {
	activeConversationId: string | null;
	onSelect: (conversationId: string | null) => void;
	workspaceId?: string;
	personalWorkspace?: { id: string; organizationId: string };
	showArchived: boolean;
	showAutomated: boolean;
	normalizedSearch: string | undefined;
	activeAutomatedId: string | undefined;
	extras: ReadonlyMap<string, TediChatListRow>;
}) {
	const queryClient = useQueryClient();
	const common = useCommonChatActions();
	const { afterChange, beginOptimistic, rollbackOptimistic } =
		conversationMutationCallbacks(queryClient, {
			workspaceId,
			organizationId: personalWorkspace?.organizationId,
			showArchived,
			showAutomated,
			normalizedSearch,
			activeAutomatedId,
		});
	const rename = useMutation({
		mutationFn: (input: { conversationId: string; title: string }) =>
			changeConversation({ type: "rename", ...input }, () =>
				osApi.kernelRuntime.renameConversation(input),
			),
		onMutate: (input) =>
			beginOptimistic(input.conversationId, (conversation) => ({
				...conversation,
				title: input.title,
			})),
		onError: (_error, _input, context) => {
			if (context) rollbackOptimistic(context);
		},
		// The server's echo is synthetic, so the refetch — not the response — is
		// what confirms the optimistic value.
		onSettled: afterChange,
	});
	const pin = useMutation({
		mutationFn: (input: { conversationId: string; pinned: boolean }) =>
			changeConversation({ type: "pin", ...input }, () =>
				osApi.kernelRuntime.pinConversation(input),
			),
		onMutate: (input) =>
			beginOptimistic(
				input.conversationId,
				pinnedConversationPatch(input.pinned, new Date().toISOString()),
			),
		onError: (_error, _input, context) => {
			if (context) rollbackOptimistic(context);
		},
		onSettled: afterChange,
	});
	const chatActions = useChatActions({
		run: (conversationId, change) =>
			changeConversation({ ...change, conversationId }, () =>
				change.type === "archive"
					? osApi.kernelRuntime.archiveConversation({
							conversationId,
							archived: change.archived,
						})
					: change.type === "delete"
						? osApi.kernelRuntime.deleteConversation({ conversationId })
						: Promise.reject(new Error("This older chat cannot be changed.")),
			),
		onDone: (ids, change) => {
			const deleted = change.type === "delete";
			if (
				activeConversationId &&
				ids.includes(activeConversationId) &&
				(deleted || (change.type === "archive" && change.archived))
			)
				onSelect(null);
			const refreshed = new Set<string | undefined>();
			for (const conversationId of ids) {
				const address = parseTediChatConversationId(conversationId);
				if (address && deleted)
					removeRecentWorkspaceChat(
						queryClient,
						address.workspaceId,
						address.conversationId,
					);
				if (refreshed.has(address?.workspaceId)) continue;
				refreshed.add(address?.workspaceId);
				void afterChange(undefined, null, { conversationId });
			}
			// Unread replies of deleted chats stop counting.
			if (deleted) refreshUnread(queryClient);
		},
		onNewTitle: (conversationId) =>
			void afterChange(undefined, null, { conversationId }),
	});
	const target = (conversation: HomeConversation): ActionChat => ({
		id: conversation.id,
		fullId: conversation.id,
		title: conversationTitle(conversation),
		state: extras.get(conversation.id),
		archived: conversation.status === "archived",
		fixed: isFixedConversation(conversation.id),
		running: extras.get(conversation.id)?.running === true,
	});
	const menuActions = (
		conversation: HomeConversation,
	): ConversationAction[] => {
		return chatActions.actions([target(conversation)], {
			extra: [
				...common.actions({
					fullId: conversation.id,
					title: conversationTitle(conversation),
					pinned: isPinned(conversation),
					running: extras.get(conversation.id)?.running,
					setPinned: (pinned) =>
						pin.mutate({ conversationId: conversation.id, pinned }),
				}),
				...(parseTediChatConversationId(conversation.id)
					? []
					: [
							{
								label: "Download as Markdown",
								icon: <DownloadSimple size={14} />,
								onSelect: () =>
									saveConversationMarkdown(
										conversation.id,
										conversationTitle(conversation),
									),
							},
						]),
			],
		});
	};
	const isConversationPending = (conversationId: string) =>
		(pin.isPending && pin.variables?.conversationId === conversationId) ||
		chatActions.titling === conversationId ||
		(rename.isPending && rename.variables?.conversationId === conversationId);
	const footer = (
		<>
			{pin.isError && (
				<div role="alert">
					<Text role="label" tone="error">
						{errorMessage(pin.error, "Could not update the pin.")}
					</Text>
				</div>
			)}
			{rename.isError && (
				<div role="alert">
					<Text role="label" tone="error">
						{errorMessage(rename.error, "Could not rename the chat.")}
					</Text>
				</div>
			)}
			{chatActions.dialogs}
			{common.dialog}
		</>
	);
	return {
		rename,
		/** Opening a chat marked unread reads it, wherever it runs. */
		read: (conversationId: string) => {
			if (extras.get(conversationId)?.unreadAt)
				void changeConversation(
					{ type: "state", conversationId, change: { unread: false } },
					async () => {},
				).then(
					() => void afterChange(undefined, null, { conversationId }),
					// It stays marked unread.
					() => undefined,
				);
		},
		menuActions,
		selectionActions: (
			conversations: readonly HomeConversation[],
			clear: () => void,
		) => chatActions.actions(conversations.map(target), { clear }),
		isConversationPending,
		footer,
	};
}
