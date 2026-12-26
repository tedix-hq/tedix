import { ChatConversationHeader } from "@/components/chat-conversation-header";
import { ChatTopbar } from "./chat-topbar";
import { ChatSidebarToggle } from "@/components/chat-sidebar-toggle";

/**
 * The compact header above the active conversation. A Tedi chat brings its
 * own way back once it opens; until then, a phone still needs one to reach
 * the list.
 */
export function ChatActiveHeader({
	showTediChat,
	tediWorkspaceId,
	activeConversationId,
	onToggleList,
	onDeleted,
}: {
	showTediChat: boolean;
	tediWorkspaceId: string | null;
	activeConversationId: string | null;
	onToggleList: () => void;
	onDeleted: () => void;
}) {
	if (showTediChat) {
		if (tediWorkspaceId) return null;
		return (
			<div className="chat-compact-header">
				<ChatSidebarToggle onClick={onToggleList} />
			</div>
		);
	}
	return (
		<ChatTopbar>
			<div className="chat-compact-header">
				<ChatConversationHeader
					key={activeConversationId}
					conversationId={activeConversationId}
					onBack={onToggleList}
					onDeleted={onDeleted}
				/>
			</div>
		</ChatTopbar>
	);
}
