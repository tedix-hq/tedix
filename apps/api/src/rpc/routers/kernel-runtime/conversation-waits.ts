import {
	getProviderEventSubscription,
	listConversationWakeSubscriptions,
} from "@tedix/db/queries/provider-events";
import { disableSubscription } from "../../../services/provider-events/subscriptions";
import { ensureHomeConversationAccess } from "../kernel/run-store";
import { resolveOrganizationId } from "../kernel/runtime-shared";
import { AUTHZ, ErrorCodes, createError } from "../../orpc";
import { authed } from "./policy-normalization";

export const listConversationWaitsRoute = authed.listConversationWaits
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		await ensureHomeConversationAccess(context, {
			conversationId: input.conversationId,
			organizationId,
			required: "read",
		});
		return {
			waits: await listConversationWakeSubscriptions(
				context.db,
				organizationId,
				input.conversationId,
			),
		};
	});

/** Stopping a wait is like stopping a run: it needs edit access to the conversation. */
export const stopConversationWaitRoute = authed.stopConversationWait
	.use(AUTHZ.homeUse)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		await ensureHomeConversationAccess(context, {
			conversationId: input.conversationId,
			organizationId,
			required: "edit",
		});
		const row = await getProviderEventSubscription(
			context.db,
			organizationId,
			input.subscriptionId,
		);
		if (!row || row.wakeConversationId !== input.conversationId)
			throw createError(ErrorCodes.NOT_FOUND, "Wait not found");
		if (row.status === "disabled") return { stopped: false };
		await disableSubscription(context, organizationId, row.id);
		return { stopped: true };
	});
