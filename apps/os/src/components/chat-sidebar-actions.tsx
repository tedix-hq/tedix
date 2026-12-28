import { useBulkChatActions } from "@/components/chat-bulk-actions";
import { ChatMoveDialog } from "@/components/chat-move-dialog";
import { pinnedConversationPatch } from "@/components/chat-conversation-optimistic";
import {
	CONVERSATION_EXPORT_TRUNCATION_NOTE,
	conversationMenuActions,
	conversationTitle,
	downloadConversationMarkdown,
} from "@/components/chat-conversations";
import {
	changeConversation,
	conversationMutationCallbacks,
	useRegenerateTitle,
} from "@/components/chat-sidebar-mutations";
import { ChatSnoozeDialog } from "@/components/chat-snooze-dialog";
import { chatStateActions, snoozeChat } from "@/components/chat-state-actions";
import { ConfirmDialog } from "@/components/confirm-dialog";
import type { ConversationAction } from "@/components/conversation-list-row";
import { toast } from "@/components/kumo/toast";
import { useSideChatsToDelete } from "@/components/use-side-chats-to-delete";
import { Text } from "@/components/kumo/text";
import { copyText } from "@/hooks/use-copy-text";
import { osApi } from "@/lib/api";
import {
	parseTediChatConversationId,
	type TediChatListRow,
} from "@/lib/chat-tedi-conversations";
import { errorMessage } from "@/lib/orpc-error";
import { offerUndo } from "@/lib/undo-toast";
import { removeRecentWorkspaceChat } from "@/lib/recent-workspace-chats-cache";
import { refreshUnread } from "@/lib/workspace-unread";
import {
	Archive,
	ArrowCounterClockwise,
	ArrowsLeftRight,
	DownloadSimple,
	Link as LinkIcon,
	PushPin,
	PushPinSlash,
	Sparkle,
	Trash,
} from "@phosphor-icons/react";
import type { HomeConversation } from "@tedix/api-contract/schemas/kernel-conversations";
import type { WorkspaceChatStateChange } from "@tedix/api-contract/schemas/workspace-chat-state";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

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
	now = Date.now(),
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
	now?: number;
}) {
	const queryClient = useQueryClient();
	const [deleteTarget, setDeleteTarget] = useState<HomeConversation | null>(
		null,
	);
	const sideChats = useSideChatsToDelete(deleteTarget?.id ?? null);
	const [moveTarget, setMoveTarget] = useState<{
		workspaceId: string;
		conversationId: string;
		open: boolean;
	} | null>(null);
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
	const remove = useMutation({
		mutationFn: async (input: { conversationId: string }) => {
			await sideChats.deleteSideChats();
			await changeConversation({ type: "delete", ...input }, () =>
				osApi.kernelRuntime.deleteConversation(input),
			);
		},
		onSuccess: (_output, variables) => {
			setDeleteTarget(null);
			if (variables.conversationId === activeConversationId) onSelect(null);
			const address = parseTediChatConversationId(variables.conversationId);
			if (address) {
				removeRecentWorkspaceChat(
					queryClient,
					address.workspaceId,
					address.conversationId,
				);
				// Its unread replies stop counting.
				refreshUnread(queryClient);
			}
		},
		onSettled: (output, error, variables) =>
			parseTediChatConversationId(variables.conversationId) && !error
				? undefined
				: afterChange(output, error, variables),
	});
	const [snoozing, setSnoozing] = useState<string | null>(null);
	// Snooze, settle and unread exist for workspace chats only.
	const chatState = useMutation({
		mutationFn: (input: {
			conversationId: string;
			change: WorkspaceChatStateChange;
		}) =>
			changeConversation({ type: "state", ...input }, () =>
				Promise.reject(new Error("This older chat cannot be changed.")),
			),
		onSettled: afterChange,
	});
	const changeState =
		(conversationId: string) => (change: WorkspaceChatStateChange) =>
			chatState.mutate({ conversationId, change });
	const archive = useMutation({
		mutationFn: (input: { conversationId: string; archived: boolean }) =>
			changeConversation({ type: "archive", ...input }, () =>
				osApi.kernelRuntime.archiveConversation(input),
			),
		onSuccess: (_output, variables) => {
			if (
				variables.archived &&
				variables.conversationId === activeConversationId
			) {
				onSelect(null);
			}
		},
		onSettled: afterChange,
	});
	const regenerateTitle = useRegenerateTitle(
		(conversationId) => void afterChange(undefined, null, { conversationId }),
	);
	const bulk = useBulkChatActions({
		deleteNote:
			"These chats and their messages are permanently deleted. Files saved in a workspace stay there.",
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
		onDone: (ids, type) => {
			if (
				activeConversationId &&
				(type === "delete" ||
					(type === "archive" &&
						extras.get(activeConversationId)?.status !== "archived")) &&
				ids.includes(activeConversationId)
			)
				onSelect(null);
			const refreshed = new Set<string | undefined>();
			for (const conversationId of ids) {
				const address = parseTediChatConversationId(conversationId);
				if (address && type === "delete")
					removeRecentWorkspaceChat(
						queryClient,
						address.workspaceId,
						address.conversationId,
					);
				if (refreshed.has(address?.workspaceId)) continue;
				refreshed.add(address?.workspaceId);
				void afterChange(undefined, null, { conversationId });
			}
			if (type === "delete") refreshUnread(queryClient);
		},
	});
	const menuActions = (
		conversation: HomeConversation,
	): ConversationAction[] => {
		const actions = conversationMenuActions(conversation);
		const address = parseTediChatConversationId(conversation.id);
		const extra = extras.get(conversation.id);
		const setArchived = (archived: boolean) =>
			archive.mutate({ conversationId: conversation.id, archived });
		const setPinned = (pinned: boolean) =>
			pin.mutate({ conversationId: conversation.id, pinned });
		return [
			...(address
				? [
						{
							label: "Regenerate title",
							icon: <Sparkle size={14} />,
							disabled: regenerateTitle.isPending,
							onSelect: () => regenerateTitle.mutate(conversation.id),
						},
					]
				: []),
			...(address && extra && conversation.status !== "archived"
				? chatStateActions({
						state: extra,
						now,
						change: changeState(conversation.id),
						onSnooze: () => setSnoozing(conversation.id),
					})
				: []),
			...(actions.archive
				? [
						{
							label: actions.archive === "archive" ? "Archive" : "Restore",
							icon:
								actions.archive === "archive" ? (
									<Archive size={14} />
								) : (
									<ArrowCounterClockwise size={14} />
								),
							onSelect: () => {
								const archived = actions.archive === "archive";
								setArchived(archived);
								if (archived)
									offerUndo("Chat archived", () => setArchived(false));
							},
						},
					]
				: []),
			{
				label: "Copy link",
				icon: <LinkIcon size={14} />,
				onSelect: () => {
					const url = new URL("/chat", window.location.origin);
					url.searchParams.set("conversation", conversation.id);
					void copyText(url.toString()).then((ok) =>
						ok
							? toast.message("Link copied")
							: toast.error("Could not copy the link"),
					);
				},
			},
			...(address
				? []
				: [
						{
							label: "Download as Markdown",
							icon: <DownloadSimple size={14} />,
							onSelect: () =>
								void downloadConversationMarkdown(
									conversation.id,
									conversationTitle(conversation),
								)
									.then((truncated) => {
										if (truncated)
											toast.warning(CONVERSATION_EXPORT_TRUNCATION_NOTE);
									})
									.catch(() =>
										toast.error("Could not download the chat. Try again."),
									),
						},
					]),
			{
				label: actions.pin === "pin" ? "Pin" : "Unpin",
				icon:
					actions.pin === "pin" ? (
						<PushPin size={14} />
					) : (
						<PushPinSlash size={14} />
					),
				onSelect: () => {
					const pinned = actions.pin === "pin";
					setPinned(pinned);
					if (!pinned) offerUndo("Chat unpinned", () => setPinned(true));
				},
			},
			...(address
				? [
						{
							label: "Move to…",
							icon: <ArrowsLeftRight size={14} />,
							disabled: extras.get(conversation.id)?.running,
							onSelect: () => setMoveTarget({ ...address, open: true }),
						},
					]
				: []),
			...(actions.delete
				? [
						{
							label: "Delete",
							icon: <Trash size={14} />,
							destructive: true,
							disabled: extras.get(conversation.id)?.running,
							onSelect: () => setDeleteTarget(conversation),
						},
					]
				: []),
		];
	};
	const isConversationPending = (conversationId: string) =>
		(pin.isPending && pin.variables?.conversationId === conversationId) ||
		(regenerateTitle.isPending &&
			regenerateTitle.variables === conversationId) ||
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
			{archive.isError && (
				<div role="alert">
					<Text role="label" tone="error">
						{errorMessage(
							archive.error,
							archive.variables?.archived
								? "Could not archive the chat."
								: "Could not restore the chat.",
						)}
					</Text>
				</div>
			)}
			{chatState.isError && (
				<div role="alert">
					<Text role="label" tone="error">
						{errorMessage(chatState.error, "Could not update the chat.")}
					</Text>
				</div>
			)}
			{bulk.dialogs}
			<ChatSnoozeDialog
				onOpenChange={(open) => {
					if (!open) setSnoozing(null);
				}}
				onSnooze={(until) => {
					const state = snoozing ? extras.get(snoozing) : undefined;
					if (snoozing && state)
						snoozeChat(state, until, changeState(snoozing));
				}}
				open={snoozing !== null}
			/>
			{moveTarget && (
				<ChatMoveDialog
					{...moveTarget}
					onClose={() => setMoveTarget({ ...moveTarget, open: false })}
				/>
			)}
			<ConfirmDialog
				open={deleteTarget !== null}
				onOpenChange={(open) => {
					if (!open) {
						setDeleteTarget(null);
						remove.reset();
					}
				}}
				title="Delete chat"
				description={
					deleteTarget
						? `“${conversationTitle(deleteTarget)}” and its messages are permanently deleted. ${parseTediChatConversationId(deleteTarget.id) ? "Files saved in the workspace stay there." : "Anything still working is stopped first. Accepted Work stays on the board."} You can’t undo this.${sideChats.note}`
						: null
				}
				confirmLabel="Delete"
				pendingLabel="Deleting…"
				destructive
				isPending={remove.isPending}
				confirmDisabled={sideChats.checking || sideChats.error !== null}
				error={sideChats.error}
				onConfirm={() => {
					if (deleteTarget) remove.mutate({ conversationId: deleteTarget.id });
				}}
			>
				{/* Delete remains authoritative: keep the row until the server confirms. */}
				{remove.isPending && (
					<Text
						as="p"
						className="m-0"
						role="label"
						tone="secondary"
						aria-live="polite"
						data-slot="delete-pending"
					>
						Waiting for the server to confirm the delete…
					</Text>
				)}
				{remove.isError && (
					<div role="alert">
						<Text role="label" tone="error">
							{errorMessage(remove.error, "Could not delete the chat.")}
						</Text>
					</div>
				)}
			</ConfirmDialog>
		</>
	);
	return {
		rename,
		/** Opening a chat marked unread reads it, wherever it runs. */
		read: (conversationId: string) => {
			if (extras.get(conversationId)?.unreadAt)
				changeState(conversationId)({ unread: false });
		},
		menuActions,
		bulkActions: bulk.actions,
		isConversationPending,
		footer,
	};
}
