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
 * The side chats that go with chats being deleted: the person's own, in their
 * private workspace. `parents` is null or empty while nothing is being deleted.
 */
export function useSideChatsToDelete(
	parents: string | readonly string[] | null,
) {
	const parentIds = typeof parents === "string" ? [parents] : (parents ?? []);
	const open = parentIds.length > 0;
	const queryClient = useQueryClient();
	const { personal, personalWorkspace } = useChatPersonalWorkspace({
		needsFreshChat: false,
		enabled: open,
	});
	const workspaceId = personalWorkspace?.id;
	const sideChats = useQuery({
		queryKey: sideChatsToDeleteQueryKey(workspaceId, parentIds),
		enabled: open && workspaceId !== undefined,
		gcTime: 0,
		queryFn: async ({ signal }) =>
			new Map(
				await Promise.all(
					parentIds.map(async (parentId) => {
						const search = new URLSearchParams({
							sideChatParentId: parentId,
							archived: "1",
						});
						const response = await fetch(
							`/workspace/${workspaceId}/chat?${search}`,
							{ signal, credentials: "include" },
						);
						if (!response.ok)
							throw new Error("Could not check for side chats.");
						const found = SideChats.parse(await response.json());
						return [parentId, found.map(({ id }) => id)] as const;
					}),
				),
			),
	});
	const remove = useMutation({
		mutationFn: async (parentId: string | undefined) => {
			for (const id of (parentId && sideChats.data?.get(parentId)) || []) {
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
	const ids = new Set(
		[...(sideChats.data?.values() ?? [])]
			.flat()
			.map((id) => tediChatConversationId(workspaceId!, id)),
	);
	const count = ids.size;
	const from = parentIds.length > 1 ? "them" : "it";
	return {
		/** The `ws:` ids of those side chats. */
		ids: ids as ReadonlySet<string>,
		/** Said after the dialog's own sentence; empty without side chats. */
		note:
			count === 0
				? ""
				: count === 1
					? ` Your side chat from ${from} is deleted too.`
					: ` Your ${count} side chats from ${from} are deleted too.`,
		checking:
			open &&
			(personal.isPending ||
				(workspaceId !== undefined && sideChats.isFetching)),
		error: open ? (personal.error ?? sideChats.error) : null,
		deleting: remove.isPending,
		// Not the failure of a chat whose dialog was cancelled.
		deleteError:
			remove.variables && parentIds.includes(remove.variables)
				? remove.error
				: null,
		/** Of one parent; the only one when it is not named. */
		deleteSideChats: (parentId = parentIds[0]) => remove.mutateAsync(parentId),
	};
}
