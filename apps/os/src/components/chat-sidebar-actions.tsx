import { ChatMoveDialog } from "@/components/chat-move-dialog";
import {
	beginOptimisticConversationPatch,
	type OptimisticConversationContext,
	pinnedConversationPatch,
	rollbackOptimisticConversationPatch,
} from "@/components/chat-conversation-optimistic";
import {
	CONVERSATION_EXPORT_TRUNCATION_NOTE,
	conversationMenuActions,
	conversationTitle,
	downloadConversationMarkdown,
} from "@/components/chat-conversations";
import { ConfirmDialog } from "@/components/confirm-dialog";
import type { ConversationAction } from "@/components/conversation-list-row";
import { toast } from "@/components/kumo/toast";
import { Text } from "@/components/kumo/text";
import { copyText } from "@/hooks/use-copy-text";
import { osApi } from "@/lib/api";
import {
	parseTediChatConversationId,
	type TediChatListRow,
} from "@/lib/chat-tedi-conversations";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import {
	homeConversationsQueryKey,
	workspaceChatSearchKey,
} from "@/lib/query-options/home";
import { removeRecentWorkspaceChat } from "@/lib/recent-workspace-chats-cache";
import {
	Archive,
	ArrowCounterClockwise,
	ArrowsLeftRight,
	DownloadSimple,
	Link as LinkIcon,
	PushPin,
	PushPinSlash,
	Trash,
} from "@phosphor-icons/react";
import type { HomeConversation } from "@tedix/api-contract/schemas/kernel-conversations";
import type { WorkspaceChatAction } from "@tedix/api-contract/schemas/workspace-chat-actions";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

async function changeWorkspaceChat(
	address: { workspaceId: string; conversationId: string },
	action: WorkspaceChatAction,
): Promise<void> {
	const retryMessage = "This conversation changed or is busy. Try again.";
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
		throw new Error("You don't have permission to change this conversation.");
	throw new Error(
		"The workspace could not change this conversation. Try again.",
	);
}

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
	const [deleteTarget, setDeleteTarget] = useState<HomeConversation | null>(
		null,
	);
	const [moveTarget, setMoveTarget] = useState<{
		workspaceId: string;
		conversationId: string;
		open: boolean;
	} | null>(null);
	const invalidate = (conversationId: string) => {
		const address = parseTediChatConversationId(conversationId);
		return address
			? Promise.all([
					queryClient.invalidateQueries({
						queryKey: workspaceChatSearchKey(
							personalWorkspace?.organizationId,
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
	const changeConversation = async (
		action: WorkspaceChatAction,
		changeHome: () => Promise<unknown>,
	) => {
		const address = parseTediChatConversationId(action.conversationId);
		if (address) await changeWorkspaceChat(address, action);
		else await changeHome();
	};
	/**
	 * The ONE optimistic write in this app, and it is scoped deliberately.
	 *
	 * Rename and pin are the only mutations here that are REVERSIBLE and
	 * IDEMPOTENT: both are event-sourced display overlays (a title, a pinned
	 * marker) whose inverse call restores the previous state exactly, and
	 * neither dispatches a run, spends budget, resolves an approval, publishes
	 * anything, or deletes anything. The canonical list refetch confirms them.
	 *
	 * Delete stays authoritative-only right below: it is destructive, and a row
	 * that vanishes before the server agreed is a lie the operator acts on.
	 *
	 * Rollback is a SNAPSHOT restore, not an inverse patch: an inverse would
	 * lose a concurrent write that landed between `onMutate` and `onError`.
	 */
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
	const afterChange = (
		_output: unknown,
		_error: unknown,
		{ conversationId }: { conversationId: string },
	) => invalidate(conversationId);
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
		mutationFn: (input: { conversationId: string }) =>
			changeConversation({ type: "delete", ...input }, () =>
				osApi.kernelRuntime.deleteConversation(input),
			),
		onSuccess: (_output, variables) => {
			setDeleteTarget(null);
			if (variables.conversationId === activeConversationId) onSelect(null);
			const address = parseTediChatConversationId(variables.conversationId);
			if (address)
				removeRecentWorkspaceChat(
					queryClient,
					address.workspaceId,
					address.conversationId,
				);
		},
		onSettled: (output, error, variables) =>
			parseTediChatConversationId(variables.conversationId) && !error
				? undefined
				: afterChange(output, error, variables),
	});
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
	const menuActions = (
		conversation: HomeConversation,
	): ConversationAction[] => {
		const actions = conversationMenuActions(conversation);
		const address = parseTediChatConversationId(conversation.id);
		return [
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
							onSelect: () =>
								archive.mutate({
									conversationId: conversation.id,
									archived: actions.archive === "archive",
								}),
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
										toast.error(
											"Could not download the conversation. Try again.",
										),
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
				onSelect: () =>
					pin.mutate({
						conversationId: conversation.id,
						pinned: actions.pin === "pin",
					}),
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
						{errorMessage(rename.error, "Could not rename the conversation.")}
					</Text>
				</div>
			)}
			{archive.isError && (
				<div role="alert">
					<Text role="label" tone="error">
						{errorMessage(
							archive.error,
							archive.variables?.archived
								? "Could not archive the conversation."
								: "Could not restore the conversation.",
						)}
					</Text>
				</div>
			)}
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
				title="Delete conversation"
				description={
					deleteTarget
						? `“${conversationTitle(deleteTarget)}” and its messages are permanently deleted. ${parseTediChatConversationId(deleteTarget.id) ? "Files saved in the workspace stay there." : "Anything still working is stopped first. Accepted Work stays on the board."} You can’t undo this.`
						: null
				}
				confirmLabel="Delete"
				pendingLabel="Deleting…"
				destructive
				isPending={remove.isPending}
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
							{errorMessage(remove.error, "Could not delete the conversation.")}
						</Text>
					</div>
				)}
			</ConfirmDialog>
		</>
	);
	return {
		rename,
		menuActions,
		isConversationPending,
		footer,
	};
}
