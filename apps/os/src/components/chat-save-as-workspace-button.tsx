import { FolderPlus } from "@phosphor-icons/react";
import type { HomeConversation } from "@tedix/api-contract/schemas/kernel-conversations";
import {
	useInfiniteQuery,
	useMutation,
	useQueryClient,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
	conversationListQueryOptions,
	conversationTitle,
} from "@/components/chat-conversations";
import { CHAT_CONVERSATIONS_QUERY_KEY } from "@/components/chat-sidebar";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";

/** Workspace names are capped at 120 characters by the contract. */
const WORKSPACE_NAME_MAX_CHARS = 120;

/**
 * "Save as workspace" for a chat that has none: the conversation and the
 * outputs it made move into a new workspace, which then opens with it.
 */
export function SaveAsWorkspaceButton({
	conversationId,
}: {
	conversationId: string;
}) {
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const conversations = useInfiniteQuery(
		conversationListQueryOptions(undefined, false),
	);
	const conversation =
		conversations.data?.pages
			.flatMap((page) => page.conversations ?? [])
			.find((candidate: HomeConversation) => candidate.id === conversationId) ??
		null;
	const save = useMutation({
		mutationFn: (input: { conversationId: string; name: string }) =>
			osApi.osWorkspaces.workspaces.createFromConversation(input),
		onSuccess: ({ workspace }) => {
			void queryClient.invalidateQueries({
				queryKey: osQueryKeys.workspaces(),
			});
			void queryClient.invalidateQueries({ queryKey: osQueryKeys.outputs() });
			void queryClient.invalidateQueries({
				queryKey: CHAT_CONVERSATIONS_QUERY_KEY,
			});
			void navigate({
				to: "/workspace/$workspaceId",
				params: { workspaceId: workspace.id },
				search: { conversation: conversationId },
			});
		},
	});
	// Only a chat the list knows to have no workspace can be saved as one.
	if (!conversation || conversation.workspaceId) return null;
	return (
		<div className="flex min-w-0 shrink-0 items-center justify-end gap-2">
			{save.isError ? (
				<Text as="span" role="caption" tone="error">
					{errorMessage(save.error, "The workspace could not be created.")}
				</Text>
			) : null}
			<Button
				loading={save.isPending}
				disabled={save.isPending}
				onClick={() =>
					save.mutate({
						conversationId,
						name: conversationTitle(conversation).slice(
							0,
							WORKSPACE_NAME_MAX_CHARS,
						),
					})
				}
				size="sm"
				variant="ghost"
			>
				<FolderPlus size={14} />
				Save as workspace
			</Button>
		</div>
	);
}
