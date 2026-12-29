import { createFileRoute } from "@tanstack/react-router";
import { ChatPage } from "@/components/chat-page";
import { validateChatSearch } from "@/lib/canvas-search";
import {
	parseTediChatConversationId,
	tediChatConversationId,
} from "@/lib/chat-tedi-conversations";
import { useMovedChat } from "@/lib/use-moved-chat";

export const Route = createFileRoute("/_session/_tenant/chat")({
	validateSearch: validateChatSearch,
	beforeLoad: ({ cause, search }) => {
		// A workspace chat connects when its link is pointed at. Moving between
		// chats on this page already keeps one connection.
		const chat = parseTediChatConversationId(search.conversation);
		if (cause === "stay" || !chat) return;
		void import("@/lib/workspace-chat-early")
			.then((early) =>
				early.openWorkspaceChatEarly(chat.workspaceId, chat.conversationId),
			)
			.catch(() => undefined);
	},
	component: ChatRoute,
});

function ChatRoute() {
	const { conversation } = Route.useSearch();
	const navigate = Route.useNavigate();
	useMovedChat(
		parseTediChatConversationId(conversation),
		({ workspaceId, conversationId }) =>
			void navigate({
				search: {
					conversation: tediChatConversationId(workspaceId, conversationId),
				},
				replace: true,
			}),
	);
	return <ChatPage />;
}
