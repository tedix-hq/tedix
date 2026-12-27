import { useEffect, useState } from "react";
import type { SideChatSession } from "@/components/chat-side-chat";
import type { StartSideChat } from "@/components/start-side-chat-button";
import { toast } from "@/components/kumo/toast";
import { errorMessage } from "@/lib/orpc-error";
import { writeWorkspaceChatDraft } from "@/lib/workspace-chat-draft";

/** The private side chat opened from a message of the active conversation. */
export function useChatSideChat({
	activeConversationId,
	openPrivateWorkspace,
}: {
	activeConversationId: string | null;
	/** Absent while the private workspace is being created. */
	openPrivateWorkspace: (() => Promise<{ id: string }>) | undefined;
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
	const startSideChat:
		| ((...args: [string, Parameters<StartSideChat>[1]?]) => void)
		| undefined =
		activeConversationId && openPrivateWorkspace
			? (text, appendToParent?: (text: string) => boolean) => {
					const trigger =
						document.activeElement instanceof HTMLElement
							? document.activeElement
							: null;
					void (async () => {
						try {
							const workspace = await openPrivateWorkspace();
							const id = `side:${crypto.randomUUID()}`;
							if (text)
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
