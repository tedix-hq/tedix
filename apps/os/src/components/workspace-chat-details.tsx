import { ChatBrowserActivity } from "./chat-browser-activity";
import { workspaceBrowserActivity } from "@/lib/browser-activity";
import { ChatSideChatsSection } from "@/components/chat-side-chats-section";
import { WorkspaceChatAutomations } from "@/components/workspace-chat-automations";
import type { ChatTurn } from "@/lib/workspace-chat-state";

export function WorkspaceChatDetails({
	workspaceId,
	conversationId,
	viewOnly,
	turns,
}: {
	workspaceId: string;
	conversationId: string;
	viewOnly: boolean;
	turns: readonly ChatTurn[];
}) {
	return (
		<>
			{viewOnly ? null : (
				<WorkspaceChatAutomations
					key={conversationId}
					workspaceId={workspaceId}
					conversationId={conversationId}
					turns={turns}
				/>
			)}
			<ChatSideChatsSection />
			<ChatBrowserActivity entries={workspaceBrowserActivity(turns)} />
		</>
	);
}
