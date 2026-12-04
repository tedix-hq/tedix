import { createFileRoute, redirect } from "@tanstack/react-router";
import { ChatPage } from "@/components/chat-page";
import { validateChatSearch } from "@/lib/canvas-search";
import { osApi } from "@/lib/api";
import {
	parseTediChatConversationId,
	tediChatConversationId,
} from "@/lib/chat-tedi-conversations";

export const Route = createFileRoute("/_session/_tenant/chat")({
	validateSearch: validateChatSearch,
	beforeLoad: async ({ search }) => {
		const address = parseTediChatConversationId(search.conversation);
		if (!address) return;
		const { destination } =
			await osApi.osWorkspaces.conversations.redirect(address);
		if (destination) {
			throw redirect({
				to: "/chat",
				search: {
					conversation: tediChatConversationId(
						destination.workspaceId,
						destination.conversationId,
					),
				},
				replace: true,
			});
		}
	},
	component: ChatPage,
});
