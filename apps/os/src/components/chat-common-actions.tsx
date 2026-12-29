import {
	ArrowsLeftRight,
	DownloadSimple,
	Link as LinkIcon,
	PushPin,
	PushPinSlash,
} from "@phosphor-icons/react";
import { useState, lazy, Suspense } from "react";
import type { ConversationAction } from "@/components/conversation-list-row";
import { toast } from "@/components/kumo/toast";
import { copyText } from "@/hooks/use-copy-text";
import { parseTediChatConversationId } from "@/lib/chat-tedi-conversations";
import { useSaveWorkspaceChat } from "@/components/use-save-workspace-chat";
import { offerUndo } from "@/lib/undo-toast";

const ChatMoveDialog = lazy(async () => ({
	default: (await import("@/components/chat-move-dialog")).ChatMoveDialog,
}));

/** Pin, Copy link, Download and Move to: the same in every chat list. */
export function useCommonChatActions() {
	const [moveTarget, setMoveTarget] = useState<{
		workspaceId: string;
		conversationId: string;
		open: boolean;
	} | null>(null);
	const saveChat = useSaveWorkspaceChat();
	return {
		actions: ({
			fullId,
			title,
			pinned,
			running,
			setPinned,
		}: {
			fullId: string;
			title: string;
			pinned: boolean;
			running?: boolean;
			setPinned: (pinned: boolean) => void;
		}): ConversationAction[] => {
			const address = parseTediChatConversationId(fullId);
			return [
				{
					label: pinned ? "Unpin" : "Pin",
					icon: pinned ? <PushPinSlash size={14} /> : <PushPin size={14} />,
					onSelect: () => {
						setPinned(!pinned);
						if (pinned) offerUndo("Chat unpinned", () => setPinned(true));
					},
				},
				{
					label: "Copy link",
					icon: <LinkIcon size={14} />,
					onSelect: () => {
						const url = new URL("/chat", window.location.origin);
						url.searchParams.set("conversation", fullId);
						void copyText(url.toString()).then((ok) =>
							ok
								? toast.message("Link copied")
								: toast.error("Could not copy the link"),
						);
					},
				},
				...(address
					? [
							{
								label: "Download as Markdown",
								icon: <DownloadSimple size={14} />,
								onSelect: () => saveChat(address, title),
							},
							{
								label: "Move to…",
								icon: <ArrowsLeftRight size={14} />,
								disabled: running,
								opens: true as const,
								onSelect: () => setMoveTarget({ ...address, open: true }),
							},
						]
					: []),
			];
		},
		dialog: moveTarget ? (
			<Suspense fallback={null}>
				<ChatMoveDialog
					{...moveTarget}
					onClose={() => setMoveTarget({ ...moveTarget, open: false })}
				/>
			</Suspense>
		) : null,
	};
}
