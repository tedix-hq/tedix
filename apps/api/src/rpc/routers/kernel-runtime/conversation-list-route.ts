import {
	listsPersonChats,
	readPersonChat,
	withPersonChats,
} from "../../../services/asked-chat-management";
import { findAskedConversation } from "../../../services/asked-chat";
import { AUTHZ } from "../../orpc-authorization";
import { chatWorkspaceId } from "../kernel/conversation-ids";
import { resolveOrganizationId } from "../kernel/runtime-shared";
import { ensureHomeConversationAccess } from "../kernel/kernel-event-rows";
import { kernelConversationMatchesInput } from "./kernel-conversation-filters";
import { listKernelConversationsFromIndex } from "./kernel-conversation-index";
import { authed } from "./procedures";

export const listConversationsRoute = authed.listConversations
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		const conversationId =
			input.conversationId &&
			(await findAskedConversation(context, {
				organizationId,
				conversationId: input.conversationId,
			}));
		if (conversationId) {
			await ensureHomeConversationAccess(context, {
				conversationId,
				organizationId,
				required: "read",
			});
			if (chatWorkspaceId(conversationId)) {
				const chat = await readPersonChat(
					context,
					organizationId,
					conversationId,
				);
				return { conversations: chat ? [chat] : [], nextCursor: null };
			}
		}
		const limit = input.limit ?? 100;
		const home = await listKernelConversationsFromIndex(context, {
			organizationId,
			limit,
			list: input,
		});
		if (conversationId || input.answerCreated || !listsPersonChats(context))
			return home;
		return withPersonChats(
			context,
			{
				organizationId,
				limit,
				cursor: input.cursor,
				matches: (chat) => kernelConversationMatchesInput(chat, input),
			},
			home,
		);
	});
