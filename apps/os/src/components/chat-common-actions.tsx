import {
	ArrowsLeftRight,
	Link as LinkIcon,
	PushPin,
	PushPinSlash,
} from "@phosphor-icons/react";
import { useState } from "react";
import { ChatMoveDialog } from "@/components/chat-move-dialog";
import type { ConversationAction } from "@/components/conversation-list-row";
import { toast } from "@/components/kumo/toast";
import { copyText } from "@/hooks/use-copy-text";
import { parseTediChatConversationId } from "@/lib/chat-tedi-conversations";
import { offerUndo } from "@/lib/undo-toast";

/** Pin, Copy link and Move to: the same in every chat list. */
export function useCommonChatActions() {
	const [moveTarget, setMoveTarget] = useState<{
		workspaceId: string;
		conversationId: string;
		open: boolean;
	} | null>(null);
	return {
		actions: ({
			fullId,
			pinned,
			running,
			setPinned,
		}: {
			fullId: string;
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
			<ChatMoveDialog
				{...moveTarget}
				onClose={() => setMoveTarget({ ...moveTarget, open: false })}
			/>
		) : null,
	};
}
