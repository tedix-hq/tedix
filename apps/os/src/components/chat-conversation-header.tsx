import {
	CONVERSATION_EXPORT_TRUNCATION_NOTE,
	CONVERSATION_TITLE_FALLBACK,
	conversationListQueryOptions,
	conversationTitle,
	downloadConversationMarkdown,
} from "@/components/chat-conversations";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { WithTooltip } from "@/components/kumo/tooltip";
import { osApi } from "@/lib/api";
import { homeConversationsQueryKey } from "@/lib/query-options/home";
import {
	CaretLeft,
	Check,
	DownloadSimple,
	Info,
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

/**
 * The selected-conversation sub-header, modeled directly on the Cloudflare
 * Workshop chat: a back chevron to the conversation list, the title inline-
 * editable behind a pencil, and a delete control with confirmation
 * (`ChatInterface.tsx`, "Chat sub-header"). Rename is optimistic like the
 * list's own rename; delete is the same permanent-delete contract the list menu performs.
 * With `onToggleDetails`, an info icon opens the thread's "Chat details" panel.
 */
export function ChatConversationHeader({
	conversationId,
	workspaceId,
	onBack,
	onDeleted,
	backClassName,
	detailsOpen = false,
	onToggleDetails,
}: {
	conversationId: string | null;
	workspaceId?: string;
	onBack: () => void;
	onDeleted: () => void;
	/** Hides Back where the conversation list is already on screen. */
	backClassName?: string;
	detailsOpen?: boolean;
	onToggleDetails?: () => void;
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
	const remove = useMutation({
		mutationFn: (input: { conversationId: string }) =>
			osApi.kernelRuntime.deleteConversation(input),
		onSuccess: () => {
			setConfirmingDelete(false);
			onDeleted();
		},
		onSettled: invalidate,
	});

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
			<WithTooltip label="Back to conversations">
				<Button
					aria-label="Back to conversations"
					className={backClassName}
					onClick={onBack}
					size="icon-sm"
					variant="ghost"
				>
					<CaretLeft size={14} />
				</Button>
			</WithTooltip>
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
						className="flex-1"
					>
						{title}
					</Text>
					{conversationId === null ? null : (
						<Button
							aria-label="Rename conversation"
							onClick={() => {
								setTitleInput(
									title === CONVERSATION_TITLE_FALLBACK ? "" : title,
								);
								setEditing(true);
							}}
							size="icon-sm"
							variant="ghost"
						>
							<PencilSimple size={14} />
						</Button>
					)}
				</>
			)}
			{conversationId === null || !onToggleDetails ? null : (
				<WithTooltip label="Chat details">
					<Button
						aria-label="Chat details"
						aria-expanded={detailsOpen}
						// ChatThread's details panel.
						aria-controls="chat-details-panel"
						onClick={onToggleDetails}
						size="icon-sm"
						variant="ghost"
					>
						<Info size={14} />
					</Button>
				</WithTooltip>
			)}
			{conversationId === null ? null : (
				<WithTooltip label="Download as Markdown">
					<Button
						aria-label="Download as Markdown"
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
						size="icon-sm"
						variant="ghost"
					>
						<DownloadSimple size={14} />
					</Button>
				</WithTooltip>
			)}
			{/* A thread that does not exist yet has nothing to rename or delete. */}
			{conversationId === null ? null : (
				<Button
					aria-label="Delete conversation"
					onClick={() => setConfirmingDelete(true)}
					size="icon-sm"
					variant="ghost"
				>
					<Trash size={14} />
				</Button>
			)}
			<ConfirmDialog
				onOpenChange={setConfirmingDelete}
				open={confirmingDelete}
				title="Delete this conversation?"
				description={
					<>
						"{title}" and its messages are permanently deleted. Anything still
						working is stopped first. You can’t undo this.
					</>
				}
				confirmLabel="Delete"
				pendingLabel="Deleting…"
				destructive
				isPending={remove.isPending}
				error={remove.error}
				onConfirm={() => {
					if (conversationId) remove.mutate({ conversationId });
				}}
			/>
		</div>
	);
}
