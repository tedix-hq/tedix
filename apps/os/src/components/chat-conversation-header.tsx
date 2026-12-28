import {
	CONVERSATION_TITLE_FALLBACK,
	conversationListQueryOptions,
	conversationTitle,
	isFixedConversation,
	saveConversationMarkdown,
} from "@/components/chat-conversations";
import { useChatActions } from "@/components/chat-actions";
import { ChatActionsMenu } from "@/components/chat-actions-menu";
import { ChatFindButton } from "@/components/chat-find";
import { ChatSidebarToggle } from "@/components/chat-sidebar-toggle";
import { ChatActionItems } from "@/components/conversation-list-row";
import { ConversationTitle } from "@/components/conversation-rename-field";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { homeConversationsQueryKey } from "@/lib/query-options/home";
import { DownloadSimple } from "@phosphor-icons/react";
import type { HomeConversation } from "@tedix/api-contract/schemas/kernel-conversations";
import {
	useInfiniteQuery,
	useMutation,
	useQueryClient,
} from "@tanstack/react-query";

/** The header of an older Home chat. */
export function ChatConversationHeader({
	conversationId,
	workspaceId,
	onBack,
	onDeleted,
}: {
	conversationId: string | null;
	workspaceId?: string;
	onBack: () => void;
	onDeleted: () => void;
}) {
	const queryClient = useQueryClient();
	// The list query is the title's source of truth, so a rename made from the
	// list is reflected here without a second fetch.
	const conversations = useInfiniteQuery({
		...conversationListQueryOptions(workspaceId, false),
		enabled: conversationId !== null,
	});
	// `?? []`, not a deeper optional chain: the fixtures lane answers this
	// endpoint with a stub that has no `conversations` at all, and the header
	// crashed the whole route boundary on `.find` of undefined.
	const conversation =
		conversationId === null
			? null
			: (conversations.data?.pages
					.flatMap((page) => page.conversations ?? [])
					.find(
						(candidate: HomeConversation) => candidate.id === conversationId,
					) ?? null);
	const saved = conversation ? conversationTitle(conversation) : null;
	const title = saved === CONVERSATION_TITLE_FALLBACK ? null : saved;
	const invalidate = () =>
		queryClient.invalidateQueries({ queryKey: homeConversationsQueryKey() });
	const rename = useMutation({
		mutationFn: (input: { conversationId: string; title: string }) =>
			osApi.kernelRuntime.renameConversation(input),
		onError: (error) =>
			toast.error(errorMessage(error, "Could not rename the chat.")),
		onSettled: invalidate,
	});
	const chatActions = useChatActions({
		run: async (id, change) => {
			if (change.type === "archive")
				await osApi.kernelRuntime.archiveConversation({
					conversationId: id,
					archived: change.archived,
				});
			else await osApi.kernelRuntime.deleteConversation({ conversationId: id });
		},
		onDone: (_ids, change) => {
			void invalidate();
			if (change.type !== "archive" || change.archived) onDeleted();
		},
	});

	return (
		<div className="flex min-w-0 flex-1 items-center gap-1">
			<ChatSidebarToggle onClick={onBack} />
			<span className="chat-header-context">Home /</span>
			<ConversationTitle
				fallback={CONVERSATION_TITLE_FALLBACK}
				maxLength={200}
				onRename={
					conversationId
						? (next) => rename.mutate({ conversationId, title: next })
						: null
				}
				title={rename.isPending ? rename.variables.title : title}
			/>
			{conversationId ? <ChatFindButton /> : null}
			<ChatActionsMenu showDetails={!!conversationId}>
				{conversationId ? (
					<ChatActionItems
						actions={chatActions.actions(
							[
								{
									id: conversationId,
									fullId: conversationId,
									title: title ?? CONVERSATION_TITLE_FALLBACK,
									archived: conversation?.status === "archived",
									fixed: isFixedConversation(conversationId),
									running: false,
								},
							],
							{
								extra: [
									{
										label: "Download as Markdown",
										icon: <DownloadSimple aria-hidden />,
										onSelect: () =>
											saveConversationMarkdown(
												conversationId,
												title ?? CONVERSATION_TITLE_FALLBACK,
											),
									},
								],
							},
						)}
					/>
				) : null}
			</ChatActionsMenu>
			{chatActions.dialogs}
		</div>
	);
}
