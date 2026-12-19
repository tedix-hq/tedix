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
import { resolveProviderEventCredential } from "./credentials";
import {
	RECONCILE_INTERVAL_MS,
	recordSubscriptionFailure,
} from "./subscription-failures";
import { loadSubscription } from "./subscription-status";
import { disableSubscription } from "./subscriptions";
import type { Subscription } from "./types";

function reconciliationEvent(
	row: Subscription,
	deliveryId: string,
	// Provider input is already wrapped as untrusted data.
	event?: Record<string, unknown> | null,
) {
	return {
		kind: "skill_workflow" as const,
		organizationId: row.organizationId,
		tediId: row.tediId,
		skillId: row.skillId,
		expectedSkillRevision: row.skillRevision,
		idempotencyKey: `provider-event:${deliveryId}`,
		source: `provider:${row.adapter}`,
		params: {
			providerEvent: {
				subscriptionId: row.id,
				adapter: row.adapter,
				providerId: row.providerId,
				connectionInstanceId: row.connectionInstanceId,
				resourceKey: row.resourceKey,
				skillRevision: row.skillRevision,
				...(event ? { mcpAppId: row.mcpAppId, event } : {}),
			},
		},
	};
}
/**
 * A tedi turn in the conversation that set up the trigger. The event stays
 * wrapped as untrusted data; the tedi re-reads the source with its own tools.
 */
function conversationWakeEvent(
	row: Subscription,
	deliveryId: string,
	event?: Record<string, unknown> | null,
) {
	const wrapped = event ?? {};
	return {
		kind: "tedi_turn" as const,
		organizationId: row.organizationId,
		tediId: row.tediId,
		conversationId: row.wakeConversationId!,
		idempotencyKey: `provider-event:${deliveryId}`,
		source: `provider:${row.adapter}`,
		content: [
			...(wrapped.checkIn === true
				? []
				: [
						`An event you asked to follow arrived: ${row.resourceKey} from ${row.providerId}.`,
						"Re-read what it refers to with your own tools, then tell the person in this conversation what happened and anything they need to do.",
					]),
			typeof wrapped.notice === "string" ? wrapped.notice : "",
			typeof wrapped.content === "string" ? wrapped.content : "",
		]
			.filter(Boolean)
			.join("\n\n"),
	};
}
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
				if (wake?.conversationId.startsWith("home:")) {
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
