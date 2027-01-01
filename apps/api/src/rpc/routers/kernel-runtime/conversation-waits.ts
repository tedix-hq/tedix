import { findAskedConversation } from "../../../services/asked-chat";
import {
	getProviderEventSubscription,
	listConversationWakeSubscriptions,
} from "@tedix/db/queries/provider-events";
import { wakeOnceCheckInAt } from "../../../services/provider-events/check-in";
import { mcpEventSettings } from "../../../services/provider-events/types";
import { disableSubscription } from "../../../services/provider-events/subscriptions";
import { ensureHomeConversationAccess } from "../kernel/kernel-event-rows";
import { resolveOrganizationId } from "../kernel/runtime-shared";
import { AUTHZ } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import { authed } from "./procedures";

export const listConversationWaitsRoute = authed.listConversationWaits
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		const conversationId = await findAskedConversation(context, {
			organizationId,
			conversationId: input.conversationId,
		});
		await ensureHomeConversationAccess(context, {
			conversationId,
			organizationId,
			required: "read",
		});
		const rows = await listConversationWakeSubscriptions(
			context.db,
			organizationId,
			conversationId,
		);
		return {
			waits: rows.map((row) => {
				const at = wakeOnceCheckInAt(row);
				return {
					id: row.id,
					tediId: row.tediId,
					providerId: row.providerId,
					eventName: row.eventName,
					appName: row.appName,
					createdAt: row.createdAt,
					...(mcpEventSettings(row).followUntil ? { followsRun: true } : {}),
					checkInAt: at === null ? null : new Date(at).toISOString(),
				};
			}),
		};
	});

/** Stopping a wait is like stopping a run: it needs edit access to the conversation. */
export const stopConversationWaitRoute = authed.stopConversationWait
	.use(AUTHZ.homeUse)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		const conversationId = await findAskedConversation(context, {
			organizationId,
			conversationId: input.conversationId,
		});
		await ensureHomeConversationAccess(context, {
			conversationId,
			organizationId,
			required: "edit",
		});
		const row = await getProviderEventSubscription(
			context.db,
			organizationId,
			input.subscriptionId,
		);
		if (!row || row.wakeConversationId !== conversationId)
			throw createError(ErrorCodes.NOT_FOUND, "Wait not found");
		if (row.status === "disabled") return { stopped: false };
		await disableSubscription(context, organizationId, row.id);
		return { stopped: true };
	});
