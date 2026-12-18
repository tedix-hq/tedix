import { isNativeProviderPoll } from "@tedix/api-contract/schemas/provider-events";
import {
	addProviderEventDelivery,
	getProviderEventSubscription,
} from "@tedix/db/queries/provider-events";
import type { BaseContext } from "../../rpc/orpc";
import { callbackTokenHash, type Subscription } from "./types";

export function usesEventPayload(row: Subscription) {
	return (
		row.adapter === "mcp_events" ||
		row.adapter === "github_webhook" ||
		isNativeProviderPoll(row.adapter)
	);
}

export async function queueReconciliation(
	context: BaseContext,
	row: Subscription,
	key: string,
) {
	// Ingress callers have already verified the provider channel capability or owner authority.
	// Read status without projecting personal account metadata to the anonymous provider.
	const current = await getProviderEventSubscription(
		context.db,
		row.organizationId,
		row.id,
	);
	if (!current || current.status === "disabled") return false;
	// Event deliveries carry their event; a bare reconcile signal has none.
	if (usesEventPayload(current)) return false;
	const id = await callbackTokenHash(`${row.organizationId}:${row.id}:${key}`);
	const inserted = await addProviderEventDelivery(context.db, {
		id,
		organizationId: row.organizationId,
		subscriptionId: row.id,
		status: "pending",
		createdAt: new Date().toISOString(),
	});
	return inserted.length > 0;
}
