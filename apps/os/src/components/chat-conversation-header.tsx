import {
	CONVERSATION_EXPORT_TRUNCATION_NOTE,
	CONVERSATION_TITLE_FALLBACK,
	conversationListQueryOptions,
	conversationTitle,
	downloadConversationMarkdown,
} from "@/components/chat-conversations";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { ChatActionsMenu } from "@/components/chat-actions-menu";
import { ChatFindButton } from "@/components/chat-find";
import { ChatSidebarToggle } from "@/components/chat-sidebar-toggle";
import { Button } from "@/components/kumo/button";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { Input } from "@/components/kumo/input";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { useSideChatsToDelete } from "@/components/use-side-chats-to-delete";
import { osApi } from "@/lib/api";
import { homeConversationsQueryKey } from "@/lib/query-options/home";
import {
	Check,
	DownloadSimple,
	PencilSimple,
	Trash,
	X,
} from "@phosphor-icons/react";
import type { HomeConversation } from "@tedix/api-contract/schemas/kernel-conversations";
import {
	useInfiniteQuery,
	useMutation,
	useQueryClient,
} from "@tanstack/react-query";
import { useState } from "react";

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
	const [editing, setEditing] = useState(false);
	const [titleInput, setTitleInput] = useState("");
	const [confirmingDelete, setConfirmingDelete] = useState(false);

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
	const title = conversation
		? conversationTitle(conversation)
		: CONVERSATION_TITLE_FALLBACK;

	const invalidate = () =>
		queryClient.invalidateQueries({ queryKey: homeConversationsQueryKey() });

	const rename = useMutation({
		mutationFn: (input: { conversationId: string; title: string }) =>
			osApi.kernelRuntime.renameConversation(input),
		onSuccess: () => setEditing(false),
		onSettled: invalidate,
	});
	const sideChats = useSideChatsToDelete(
		confirmingDelete ? conversationId : null,
	);
	const remove = useMutation({
		mutationFn: async (input: { conversationId: string }) => {
			await sideChats.deleteSideChats();
			return osApi.kernelRuntime.deleteConversation(input);
		},
		onSuccess: () => {
			setConfirmingDelete(false);
			onDeleted();
		},
		onSettled: invalidate,
	});

	const startEditing = () => {
		setTitleInput(title === CONVERSATION_TITLE_FALLBACK ? "" : title);
		setEditing(true);
	};
	const saveTitle = () => {
		const next = titleInput.trim();
		if (!conversationId || !next || next === title) {
			setEditing(false);
			return;
		}
		rename.mutate({ conversationId, title: next });
	};

	return (
		<div className="canvas-chat-conversation-header flex min-w-0 flex-1 items-center gap-1">
			<ChatSidebarToggle onClick={onBack} />
			<span className="chat-header-context">Home /</span>
			{editing ? (
				<div className="flex min-w-0 flex-1 flex-col">
					<div className="flex items-center gap-1">
						<Input
							aria-label="Conversation title"
							autoFocus
							className="min-w-0 flex-1"
							size="sm"
							maxLength={200}
							onChange={(event) => setTitleInput(event.target.value)}
							onKeyDown={(event) => {
								if (event.key === "Enter") saveTitle();
								if (event.key === "Escape") setEditing(false);
							}}
							placeholder={CONVERSATION_TITLE_FALLBACK}
							value={titleInput}
						/>
						<Button
							aria-label="Save conversation title"
							disabled={!titleInput.trim() || rename.isPending}
							onClick={saveTitle}
							size="icon-sm"
							variant="ghost"
						>
							<Check size={13} />
						</Button>
						<Button
							aria-label="Cancel title edit"
							onClick={() => setEditing(false)}
							size="icon-sm"
							variant="ghost"
						>
							<X size={13} />
						</Button>
					</div>
					{rename.isError && (
						<Text role="label" tone="error">
							Could not rename. Try again.
						</Text>
					)}
				</div>
			) : (
				<>
					<Text
						as="strong"
						role="control"
						weight="medium"
						truncate
						className={conversationId ? "flex-1 max-md:hidden" : "flex-1"}
					>
						{title}
					</Text>
					{conversationId === null ? null : (
						<Button
							aria-label="Rename conversation"
							className="max-md:flex-1 max-md:min-w-0! max-md:justify-start"
							onClick={startEditing}
							size="icon-sm"
							variant="ghost"
						>
							<span className="truncate md:hidden">{title}</span>
							<PencilSimple className="max-md:hidden" size={14} />
						</Button>
					)}
				</>
			)}
			{conversationId ? <ChatFindButton /> : null}
			<ChatActionsMenu showDetails={!!conversationId}>
				{conversationId ? (
					<>
						<DropdownMenuItem
							onClick={() =>
								void downloadConversationMarkdown(conversationId, title)
									.then((truncated) => {
										if (truncated)
											toast.warning(CONVERSATION_EXPORT_TRUNCATION_NOTE);
									})
									.catch(() =>
										toast.error(
											"Could not download the conversation. Try again.",
										),
									)
							}
						>
							<DownloadSimple aria-hidden />
							Download as Markdown
						</DropdownMenuItem>
						<DropdownMenuItem
							variant="destructive"
							onClick={() => setConfirmingDelete(true)}
						>
							<Trash aria-hidden />
							Delete conversation
						</DropdownMenuItem>
					</>
				) : null}
			</ChatActionsMenu>
			<ConfirmDialog
				onOpenChange={setConfirmingDelete}
				open={confirmingDelete}
				title="Delete this conversation?"
				description={
					<>
						"{title}" and its messages are permanently deleted. Anything still
						working is stopped first. You can’t undo this.{sideChats.note}
					</>
				}
				confirmLabel="Delete"
				pendingLabel="Deleting…"
				destructive
				isPending={remove.isPending}
				confirmDisabled={sideChats.checking || sideChats.error !== null}
				error={sideChats.error ?? remove.error}
				onConfirm={() => {
					if (conversationId) remove.mutate({ conversationId });
				}}
			/>
		</div>
	);
}
