import { addProviderEventDelivery } from "@tedix/db/queries/provider-events";
import type { BaseContext } from "../../rpc/orpc";
import { callbackTokenHash, type Subscription } from "./types";

type CheckInTrigger = Pick<
	Subscription,
	"adapter" | "deliveryMode" | "wakeOnce" | "wakeConversationId"
>;

export function hasWakeOnceCheckIn(row: CheckInTrigger) {
	return (
		row.adapter === "mcp_events" &&
		row.deliveryMode === "poll" &&
		row.wakeOnce &&
		Boolean(row.wakeConversationId)
	);
}

export function wakeOnceCheckInAt(
	row: CheckInTrigger & Pick<Subscription, "createdAt" | "lastDispatchAt">,
) {
	if (!hasWakeOnceCheckIn(row) || row.lastDispatchAt) return null;
	const createdAt = Date.parse(row.createdAt);
	return Number.isFinite(createdAt) ? createdAt + 60 * 60_000 : null;
}

export function checkInDeliveryId(
	row: Pick<Subscription, "organizationId" | "id">,
) {
	return callbackTokenHash(
		`${row.organizationId}:${row.id}:wake-once-check-in`,
	);
}

/**
 * Wake the tedi once to look at the followed resource itself, because an
 * event can be missed. Delivery then switches the one-time trigger off.
 */
export async function queueWakeOnceCheckIn(
	context: BaseContext,
	row: Subscription,
) {
	const now = new Date();
	const checkInAt = wakeOnceCheckInAt(row);
	if (checkInAt === null || checkInAt > now.getTime()) return false;
	const eventArguments = JSON.stringify(row.eventArguments ?? {});
	const argumentBytes = new TextEncoder().encode(eventArguments);
	const maxArgumentBytes = 1_000;
	// Streaming decode omits any partial UTF-8 character at the cutoff.
	const argumentPreview =
		argumentBytes.length > maxArgumentBytes
			? `${new TextDecoder().decode(argumentBytes.subarray(0, maxArgumentBytes), { stream: true })}…`
			: eventArguments;
	const inserted = await addProviderEventDelivery(context.db, {
		id: await checkInDeliveryId(row),
		organizationId: row.organizationId,
		subscriptionId: row.id,
		status: "pending",
		leaseUntil: null,
		createdAt: now.toISOString(),
		payload: {
			checkIn: true,
			notice: `No ${row.resourceKey} event arrived within an hour of creating this trigger, so it is now off. Read the resource it followed (${argumentPreview}) with your own tools. If it finished, report the result; if it is still running, create a new trigger for it.`,
		},
	});
	return inserted.length > 0;
}
