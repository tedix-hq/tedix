import { createRouterClient } from "@orpc/server";
import {
	claimProviderEventDelivery,
	getProviderEventSubscription,
	hasEarlierPendingProviderEventDelivery,
	listPendingProviderEventDeliveries,
	settleProviderEventDelivery,
	updateProviderEventSubscription,
} from "@tedix/db/queries/provider-events";
import type { BaseContext } from "../../rpc/orpc";
import { buildInternalServiceBindingContext } from "../../rpc/routers/kernel/internal-service-binding-context";
import { chatWorkspaceId } from "../../rpc/routers/kernel/conversation-ids";
import { runPersonChatTurn } from "../person-chat";
import { resolveProviderEventCredential } from "./credentials";
import { conversationWakeEvent, reconciliationEvent } from "./event-builders";
import {
	RECONCILE_INTERVAL_MS,
	recordSubscriptionFailure,
} from "./subscription-failures";
import { loadSubscription } from "./subscription-status";
import { disableSubscription } from "./subscriptions";

export async function dispatchProviderEventDeliveries(context: BaseContext) {
	let sent = 0;
	const now = new Date().toISOString();
	for (const delivery of await listPendingProviderEventDeliveries(
		context.db,
		now,
	)) {
		if (
			delivery.payload?.followFinished === true &&
			(await hasEarlierPendingProviderEventDelivery(context.db, delivery, now))
		)
			continue;
		const leaseUntil = new Date(Date.now() + 60_000).toISOString();
		if (
			!(await claimProviderEventDelivery(
				context.db,
				delivery.id,
				delivery.organizationId,
				now,
				leaseUntil,
			))
		)
			continue;
		let row: Awaited<ReturnType<typeof getProviderEventSubscription>>;
		try {
			row = await getProviderEventSubscription(
				context.db,
				delivery.organizationId,
				delivery.subscriptionId,
			);
		} catch {
			// A transient lookup failure retries this delivery later and must not
			// stop the rest of the batch; an expired lease also recovers it.
			await settleProviderEventDelivery(
				context.db,
				delivery.id,
				delivery.organizationId,
				leaseUntil,
				"pending",
				now,
				new Date(Date.now() + RECONCILE_INTERVAL_MS).toISOString(),
			).catch(() => undefined);
			continue;
		}
		if (delivery.attempts >= 10 && row && row.status !== "disabled") {
			await settleProviderEventDelivery(
				context.db,
				delivery.id,
				delivery.organizationId,
				leaseUntil,
				"discarded",
				now,
			);
			await updateProviderEventSubscription(
				context.db,
				row.organizationId,
				row.id,
				{
					status: "error",
					lastError:
						"Notification delivery exhausted retries; restore access and reconcile manually",
				},
			);
			continue;
		}
		if (!row || row.status === "disabled") {
			await settleProviderEventDelivery(
				context.db,
				delivery.id,
				delivery.organizationId,
				leaseUntil,
				"discarded",
				now,
			);
			continue;
		}
		try {
			const dispatchContext = buildInternalServiceBindingContext(
				context,
				row.organizationId,
			);
			await resolveProviderEventCredential(dispatchContext, row);
			const current = await loadSubscription(
				dispatchContext,
				row.organizationId,
				row.id,
			);
			if (current.status === "disabled") {
				await settleProviderEventDelivery(
					context.db,
					delivery.id,
					delivery.organizationId,
					leaseUntil,
					"discarded",
					now,
				);
				continue;
			}
			if (row.connectionScope === "user") {
				const { resolvePersonalSubscriptionCredential } =
					await import("../personal-resource-delegation-subscription");
				const authorization = await resolvePersonalSubscriptionCredential(
					dispatchContext,
					{ subscriptionId: row.id, organizationId: row.organizationId },
				);
				const { skillsRunWorkflow } =
					await import("../../rpc/routers/cognitive-skill-runs/run-start");
				const client = createRouterClient(
					{ runWorkflow: skillsRunWorkflow },
					{ context: dispatchContext },
				);
				const event = reconciliationEvent(row, delivery.id, delivery.payload);
				await client.runWorkflow({
					tediId: row.tediId,
					skillId: row.skillId,
					expectedSkillRevision: row.skillRevision,
					idempotencyKey: event.idempotencyKey,
					params: event.params,
					resourceAccessEnvelope: authorization.resourceAccessEnvelope,
				});
			} else {
				// The credential check above proved the tedi owns this skill in this
				// organization, so the event goes straight to the queue like other
				// internal producers. The emit procedure wants a tedis:update
				// delegation the internal service principal does not carry.
				const wake = row.wakeConversationId
					? conversationWakeEvent(row, delivery.id, delivery.payload)
					: null;
				if (wake && chatWorkspaceId(wake.conversationId)) {
					// The person's own workspace chat: the tedi answers there.
					const { status } = await runPersonChatTurn(context.env, {
						organizationId: row.organizationId,
						conversationId: wake.conversationId,
						turnId: `provider-event:${delivery.id}`,
						tediId: row.tediId,
						text: wake.content,
						displayText: `News: ${row.resourceKey}`,
					});
					// A follow made moments ago may still be opening its chat.
					const opening =
						Date.now() - Date.parse(row.createdAt) < RECONCILE_INTERVAL_MS;
					if (status === "busy" || (status === "gone" && opening)) {
						await settleProviderEventDelivery(
							context.db,
							delivery.id,
							delivery.organizationId,
							leaseUntil,
							"pending",
							now,
							new Date(Date.now() + RECONCILE_INTERVAL_MS).toISOString(),
						);
						continue;
					}
					if (status === "gone") {
						// Deleting the chat is how its person stops the news.
						await disableSubscription(
							dispatchContext,
							row.organizationId,
							row.id,
						);
						await updateProviderEventSubscription(
							context.db,
							row.organizationId,
							row.id,
							{
								lastError:
									"Stopped: its chat was deleted, or its person can no longer open it",
							},
						);
						await settleProviderEventDelivery(
							context.db,
							delivery.id,
							delivery.organizationId,
							leaseUntil,
							"discarded",
							now,
						);
						continue;
					}
				} else if (wake?.conversationId.startsWith("home:")) {
					// A Home chat is the person's conversation: the tedi answers
					// there as its delegate, like an agent-run-ended notice.
					const { enqueueHomeMessage } =
						await import("../agent-run-ended-notice");
					const result = await enqueueHomeMessage(
						dispatchContext,
						{
							organizationId: row.organizationId,
							conversationId: wake.conversationId,
							delegateToTediId: row.tediId,
							idempotencyKey: `provider-event-${delivery.id}`,
							content: wake.content,
						},
						{ providerEvent: true },
					);
					if (result.status === "failed")
						throw new Error("Home did not accept the event message");
				} else {
					if (!context.env.AUTOMATION_EVENTS)
						throw new Error("Automation queue binding is not configured");
					await context.env.AUTOMATION_EVENTS.send(
						wake ?? reconciliationEvent(row, delivery.id, delivery.payload),
					);
				}
			}
			// The Home enqueue is idempotent. Persist the terminal state before
			// marking the delivery sent so a failed state write can be retried.
			if (delivery.payload?.followFinished === true)
				await disableSubscription(dispatchContext, row.organizationId, row.id);
			if (
				await settleProviderEventDelivery(
					context.db,
					delivery.id,
					delivery.organizationId,
					leaseUntil,
					"sent",
					now,
				)
			) {
				await updateProviderEventSubscription(
					context.db,
					row.organizationId,
					row.id,
					{ lastDispatchAt: now },
				);
				if (row.wakeOnce)
					await disableSubscription(
						buildInternalServiceBindingContext(context, row.organizationId),
						row.organizationId,
						row.id,
					);
				sent++;
			}
		} catch (error) {
			await settleProviderEventDelivery(
				context.db,
				delivery.id,
				delivery.organizationId,
				leaseUntil,
				"pending",
				now,
				new Date(Date.now() + RECONCILE_INTERVAL_MS).toISOString(),
			);
			await recordSubscriptionFailure(context, row, error);
		}
	}
	return sent;
}
