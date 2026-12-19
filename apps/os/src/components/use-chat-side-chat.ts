import { useEffect, useState } from "react";
import type { SideChatSession } from "@/components/chat-side-chat";
import type { StartSideChat } from "@/components/start-side-chat-button";
import { toast } from "@/components/kumo/toast";
import { errorMessage } from "@/lib/orpc-error";
import { writeWorkspaceChatDraft } from "@/lib/workspace-chat-draft";

type PersonalWorkspace = {
	id: string;
	visibility: string;
	ownerUserId?: string | null;
};

/** The private side chat opened from a message of the active conversation. */
export function useChatSideChat({
	activeConversationId,
	personalWorkspace,
	ensurePersonal,
}: {
	activeConversationId: string | null;
	personalWorkspace: PersonalWorkspace | null;
	ensurePersonal: {
		isPending: boolean;
		mutateAsync: () => Promise<{ workspace: PersonalWorkspace | null }>;
	};
}) {
	const [sideChat, setSideChat] = useState<SideChatSession | null>(null);
	const [sideOpen, setSideOpen] = useState(false);
	const parentOfSideChat =
		sideChat !== null && sideChat.parentId === activeConversationId;
	useEffect(() => {
		if (sideChat && !parentOfSideChat) {
			setSideChat(null);
			setSideOpen(false);
		}
	}, [parentOfSideChat, sideChat]);
	const startSideChat: StartSideChat | undefined =
		activeConversationId && !ensurePersonal.isPending
			? (text, appendToParent) => {
					const trigger =
						document.activeElement instanceof HTMLElement
							? document.activeElement
							: null;
					void (async () => {
						try {
							const workspace =
								personalWorkspace ??
								(await ensurePersonal.mutateAsync()).workspace;
							if (
								!workspace ||
								workspace.visibility !== "private" ||
								!workspace.ownerUserId
							)
								throw new Error("A private Chats workspace is required.");
							const id = `side:${crypto.randomUUID()}`;
							writeWorkspaceChatDraft(
								id,
								null,
								`Discuss this message from my parent chat:\n\n${text}`,
							);
							setSideChat({
								id,
								parentId: activeConversationId,
								workspaceId: workspace.id,
								appendToParent,
								trigger,
							});
							setSideOpen(true);
						} catch (error) {
							toast.error(
								errorMessage(error, "Could not open your private side chat."),
							);
						}
					})();
				}
			: undefined;
	return { sideChat, sideOpen, setSideOpen, parentOfSideChat, startSideChat };
}
