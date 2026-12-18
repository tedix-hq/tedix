import { buildInternalServiceBindingContext } from "../rpc/routers/kernel/runtime-shared";
import { createContext } from "../rpc/orpc";
import { isNativeProviderPoll } from "@tedix/api-contract/schemas/provider-events";
import {
	pruneProviderEvents,
	dueProviderEventSubscriptions,
	claimProviderEventSubscription,
	updateProviderEventSubscription,
} from "@tedix/db/queries/provider-events";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import {
	CONVERSATION_TRIGGER_WINDOW_MS,
	mcpEventSettings,
} from "../services/provider-events/types";
import { resolveProviderEventCredential } from "../services/provider-events/credentials";
import { dispatchProviderEventDeliveries } from "../services/provider-events/deliveries";
import { queueReconciliation } from "../services/provider-events/reconciliation";
import {
	recordSubscriptionFailure,
	consecutiveTimeouts,
	RECONCILE_INTERVAL_MS,
} from "../services/provider-events/subscription-failures";
import {
	disableSubscription,
	renewSubscription,
	RENEW_BEFORE_MS,
} from "../services/provider-events/subscriptions";
export async function maintainProviderEvents(
	env: CloudflareEnv,
): Promise<Record<string, number>> {
	const context = createContext(
		new Request("https://api/internal/provider-events"),
		env,
	);
	const now = new Date().toISOString();
	let renewed = 0,
		reconciled = 0,
		polled = 0,
		failed = 0;
	for (const row of await dueProviderEventSubscriptions(context.db, now)) {
		const leaseUntil = new Date(Date.now() + 60_000).toISOString();
		if (
			!(await claimProviderEventSubscription(
				context.db,
				row.organizationId,
				row.id,
				now,
				leaseUntil,
			))
		)
			continue;
		try {
			const internal = buildInternalServiceBindingContext(
				context,
				row.organizationId,
			);
			const followExpiresAt =
				row.adapter === "mcp_events" && mcpEventSettings(row).followUntil
					? Date.parse(row.createdAt) + CONVERSATION_TRIGGER_WINDOW_MS
					: Infinity;
			if (followExpiresAt <= Date.parse(now)) {
				await disableSubscription(internal, row.organizationId, row.id);
				continue;
			}
			const token = await resolveProviderEventCredential(internal, row);
			if (isNativeProviderPoll(row.adapter)) {
				const { pollNativeProviderEvents } =
					await import("../services/provider-events/native-poll");
				const result = await pollNativeProviderEvents(
					internal,
					row,
					token,
					leaseUntil,
				);
				polled += result.queued;
				await updateProviderEventSubscription(
					context.db,
					row.organizationId,
					row.id,
					{
						status: "active",
						...(!result.rateLimited ? { lastError: null } : {}),
						nextReconcileAt: new Date(
							Date.now() + RECONCILE_INTERVAL_MS,
						).toISOString(),
						leaseUntil: null,
					},
					leaseUntil,
				);
				continue;
			}
			if (row.adapter === "mcp_events") {
				const {
					pollMcpEvents,
					queueWakeOnceCheckIn,
					MCP_EVENTS_POLL_INTERVAL_MS,
					MCP_EVENTS_RENEW_BEFORE_MS,
				} = await import("../services/provider-events/mcp-events");
				let clearError = consecutiveTimeouts(row.lastError) !== null;
				let nextPollMs = MCP_EVENTS_POLL_INTERVAL_MS;
				if (row.deliveryMode === "poll") {
					const result = await pollMcpEvents(internal, row, token, leaseUntil);
					polled += result.queued;
					if (!result.queued) await queueWakeOnceCheckIn(internal, row);
					nextPollMs = result.nextPollMs;
					// Keep a wake-budget or skipped-events notice visible for this tick.
					clearError = result.rate_limited === 0 && !result.truncated;
				} else if (
					!row.expiresAt ||
					Date.parse(row.expiresAt) < Date.now() + MCP_EVENTS_RENEW_BEFORE_MS
				) {
					await renewSubscription(internal, row, token, leaseUntil);
					renewed++;
				}
				await updateProviderEventSubscription(
					context.db,
					row.organizationId,
					row.id,
					{
						status: "active",
						...(clearError ? { lastError: null } : {}),
						nextReconcileAt: new Date(
							Math.min(
								Date.now() +
									(row.deliveryMode === "poll"
										? nextPollMs
										: RECONCILE_INTERVAL_MS),
								followExpiresAt,
							),
						).toISOString(),
						leaseUntil: null,
					},
					leaseUntil,
				);
				continue;
			}
			if (
				row.deliveryMode === "push" &&
				(!row.expiresAt ||
					Date.parse(row.expiresAt) < Date.now() + RENEW_BEFORE_MS)
			) {
				await renewSubscription(internal, row, token, leaseUntil);
				renewed++;
			}
			if (
				await queueReconciliation(internal, row, `poll:${row.nextReconcileAt}`)
			)
				reconciled++;
			await updateProviderEventSubscription(
				context.db,
				row.organizationId,
				row.id,
				{
					status: "active",
					lastError: null,
					nextReconcileAt: new Date(
						Date.now() + RECONCILE_INTERVAL_MS,
					).toISOString(),
					leaseUntil: null,
				},
				leaseUntil,
			);
		} catch (error) {
			failed++;
			try {
				await recordSubscriptionFailure(context, row, error, leaseUntil);
			} catch (recordError) {
				console.error(
					`[provider-events] failed to record subscription failure subscription=${row.id}`,
					{ exception: safeExceptionTopology(recordError) },
				);
			}
		}
	}
	const pruned = await pruneProviderEvents(
		context.db,
		now,
		new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString(),
	);
	return {
		prunedChannels: pruned.channels,
		prunedDeliveries: pruned.deliveries,
		renewed,
		reconciled,
		polled,
		failed,
		dispatched: await dispatchProviderEventDeliveries(context),
	};
}
