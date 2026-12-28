import { AUTHZ } from "../../orpc-authorization";
import { resolveOrganizationId } from "../kernel/runtime-shared";
import { ensureHomeConversationAccess } from "../kernel/kernel-event-rows";
import { listKernelConversationsFromIndex } from "./kernel-conversation-index";
import { authed } from "./procedures";

export const listConversationsRoute = authed.listConversations
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		if (input.conversationId) {
			await ensureHomeConversationAccess(context, {
				conversationId: input.conversationId,
				organizationId,
				required: "read",
			});
		}
		return listKernelConversationsFromIndex(context, {
			organizationId,
			limit: input.limit ?? 100,
			list: input,
		});
	});
