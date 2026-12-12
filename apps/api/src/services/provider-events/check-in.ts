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
