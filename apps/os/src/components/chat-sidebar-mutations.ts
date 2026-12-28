import {
	beginOptimisticConversationPatch,
	type OptimisticConversationContext,
	rollbackOptimisticConversationPatch,
} from "@/components/chat-conversation-optimistic";
import { parseTediChatConversationId } from "@/lib/chat-tedi-conversations";
import { osQuery } from "@/lib/os-query-options";
import { olderChatsKey } from "@/lib/recent-workspace-chats-cache";
import {
	homeConversationsQueryKey,
	workspaceChatSearchKey,
} from "@/lib/query-options/home";
import { type QueryClient, useMutation } from "@tanstack/react-query";
import { toast } from "@/components/kumo/toast";
import { errorMessage } from "@/lib/orpc-error";
import type { HomeConversation } from "@tedix/api-contract/schemas/kernel-conversations";
import type { WorkspaceChatAction } from "@tedix/api-contract/schemas/workspace-chat-actions";

async function changeWorkspaceChat(
	address: { workspaceId: string; conversationId: string },
	action: WorkspaceChatAction,
): Promise<void> {
	const retryMessage = "This chat changed or is busy. Try again.";
	const response = await fetch(`/workspace/${address.workspaceId}/chat`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ ...action, conversationId: address.conversationId }),
	}).catch(() => {
		throw new Error(retryMessage);
	});
	if (response.status === 204) return;
	if (response.status === 409) {
		const mediaType = response.headers.get("content-type")?.split(";")[0];
		if (mediaType?.trim().toLowerCase() === "text/plain") {
			const message = (await response.text().catch(() => "")).trim();
			if (message) {
				// Some responses label JSON as plain text.
				try {
					JSON.parse(message);
				} catch {
					throw new Error(message);
				}
			}
		}
		throw new Error(retryMessage);
	}
	if (response.status === 403)
		throw new Error("You don't have permission to change this chat.");
	throw new Error("The workspace could not change this chat. Try again.");
}

export async function changeConversation(
	action: WorkspaceChatAction,
	changeHome: () => Promise<unknown>,
): Promise<void> {
	const address = parseTediChatConversationId(action.conversationId);
	if (address) await changeWorkspaceChat(address, action);
	else await changeHome();
}

/** Has a model write a new title for a workspace chat; a failure says why. */
export function useRegenerateTitle(
	onSettled?: (conversationId: string) => unknown,
) {
	return useMutation({
		mutationFn: (conversationId: string) =>
			changeConversation({ type: "regenerate_title", conversationId }, () =>
				Promise.reject(new Error("This older chat cannot be changed.")),
			),
		onError: (error) =>
			toast.error(errorMessage(error, "Could not write a new title.")),
		onSettled: (_output, _error, conversationId) => onSettled?.(conversationId),
	});
}

export function conversationMutationCallbacks(
	queryClient: QueryClient,
	{
		workspaceId,
		organizationId,
		showArchived,
		showAutomated,
		normalizedSearch,
		activeAutomatedId,
	}: {
		workspaceId?: string;
		organizationId?: string;
		showArchived: boolean;
		showAutomated: boolean;
		normalizedSearch: string | undefined;
		activeAutomatedId: string | undefined;
	},
) {
	const afterChange = (
		_output: unknown,
		_error: unknown,
		{ conversationId }: { conversationId: string },
	) => {
		const address = parseTediChatConversationId(conversationId);
		return address
			? Promise.all([
					queryClient.invalidateQueries({ queryKey: olderChatsKey() }),
					queryClient.invalidateQueries({
						queryKey: workspaceChatSearchKey(
							organizationId,
							address.workspaceId,
						),
					}),
					queryClient.invalidateQueries({
						queryKey: osQuery.workspaceUnread.recentChats.key(),
					}),
				])
			: Promise.all([
					queryClient.invalidateQueries({
						queryKey: homeConversationsQueryKey(workspaceId, false),
					}),
					queryClient.invalidateQueries({
						queryKey: homeConversationsQueryKey(workspaceId, true),
					}),
				]);
	};

	// Only Home rename and pin apply reversible edits to the visible list.
	const beginOptimistic = (
		conversationId: string,
		patch: (conversation: HomeConversation) => HomeConversation,
	) =>
		parseTediChatConversationId(conversationId)
			? undefined
			: beginOptimisticConversationPatch(
					queryClient,
					conversationId,
					patch,
					workspaceId,
					showArchived,
					normalizedSearch,
					!showAutomated && conversationId !== activeAutomatedId,
				);
	const rollbackOptimistic = (context: OptimisticConversationContext) =>
		rollbackOptimisticConversationPatch(queryClient, context);

	return { afterChange, beginOptimistic, rollbackOptimistic };
}
