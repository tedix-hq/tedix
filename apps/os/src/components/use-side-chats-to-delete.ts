import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as z from "zod";
import { changeConversation } from "@/components/chat-sidebar-mutations";
import { useChatPersonalWorkspace } from "@/components/use-chat-personal-workspace";
import { tediChatConversationId } from "@/lib/chat-tedi-conversations";
import { errorMessage } from "@/lib/orpc-error";
import { sideChatsToDeleteQueryKey } from "@/lib/query-options/home";
import {
	olderChatsKey,
	removeRecentWorkspaceChat,
} from "@/lib/recent-workspace-chats-cache";

const SideChats = z.array(z.object({ id: z.string() }));

/**
 * The side chats that go with a chat being deleted: the person's own, in their
 * private workspace. `parentId` is null while nothing is being deleted.
 */
export function useSideChatsToDelete(parentId: string | null) {
	const queryClient = useQueryClient();
	const { personal, personalWorkspace } = useChatPersonalWorkspace({
		needsFreshChat: false,
		enabled: parentId !== null,
	});
	const workspaceId = personalWorkspace?.id;
	const sideChats = useQuery({
		queryKey: sideChatsToDeleteQueryKey(workspaceId, parentId),
		enabled: parentId !== null && workspaceId !== undefined,
		gcTime: 0,
		queryFn: async ({ signal }) => {
			const search = new URLSearchParams({
				sideChatParentId: parentId!,
				archived: "1",
			});
			const response = await fetch(`/workspace/${workspaceId}/chat?${search}`, {
				signal,
				credentials: "include",
			});
			if (!response.ok) throw new Error("Could not check for side chats.");
			return SideChats.parse(await response.json());
		},
	});
	const remove = useMutation({
		mutationFn: async (_parentId: string | null) => {
			for (const { id } of sideChats.data ?? []) {
				try {
					await changeConversation(
						{
							type: "delete",
							conversationId: tediChatConversationId(workspaceId!, id),
						},
						async () => {},
					);
				} catch (error) {
					throw new Error(
						`A side chat could not be deleted, so the chat was kept. ${errorMessage(error, "Try again.")}`,
					);
				}
				removeRecentWorkspaceChat(queryClient, workspaceId!, id);
			}
		},
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: olderChatsKey() }),
	});
	const count = sideChats.data?.length ?? 0;
	const open = parentId !== null;
	return {
		/** Said after the dialog's own sentence; empty without side chats. */
		note:
			count === 0
				? ""
				: count === 1
					? " Your side chat from it is deleted too."
					: ` Your ${count} side chats from it are deleted too.`,
		checking:
			open &&
			(personal.isPending ||
				(workspaceId !== undefined && sideChats.isFetching)),
		error: open ? (personal.error ?? sideChats.error) : null,
		deleting: remove.isPending,
		// Not the failure of a chat whose dialog was cancelled.
		deleteError: remove.variables === parentId ? remove.error : null,
		deleteSideChats: () => remove.mutateAsync(parentId),
	};
}
