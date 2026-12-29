import { AGENT_BROWSER_CHAT_ENTRY } from "@tedix/api-contract/schemas/agent-browser-chat";
import { lazy, Suspense, useContext } from "react";
import { ChatConversations } from "@/components/chat-conversations-view";
import { LoadingArea } from "@/components/loading-area";
import { OsIdentityContext } from "@/lib/os-identity-context";
import { thisComputer } from "@/lib/this-computer";

const DesktopChat = lazy(async () => ({
	default: (await import("@/components/chat-desktop-sessions")).DesktopChat,
}));
const WorkspaceAppRenderer = lazy(() =>
	import("@/components/workspace-app-renderer").then((module) => ({
		default: module.WorkspaceAppRenderer,
	})),
);

/**
 * The Chat surface.
 *
 * Selection is the URL — `/chat?conversation=<id>` — so a thread is a
 * shareable, reloadable link (the embedded widget deep-links here) and
 * picking one from the list is a `replace`, never a history entry per click.
 * No param is the synthetic fresh-thread state: landing on `/chat` lands on a
 * new conversation, not on whichever thread happened to be most recent.
 *
 * A new chat runs in the selected workspace (the person's private workspace
 * by default), and its id is `ws:{workspaceId}:{conversationId}`. Older
 * Home conversations (any other id) stay on the Home path, readable and
 * continuable there.
 */
export function ChatPage() {
	const identity = useContext(OsIdentityContext);
	if (identity?.agentSession)
		return (
			<Suspense fallback={<LoadingArea />}>
				<WorkspaceAppRenderer
					manifest={{ entry: AGENT_BROWSER_CHAT_ENTRY, capabilities: [] }}
				/>
			</Suspense>
		);
	return thisComputer() === "desktop-app" ? (
		<Suspense fallback={<LoadingArea />}>
			<DesktopChat />
		</Suspense>
	) : (
		<ChatConversations />
	);
}
