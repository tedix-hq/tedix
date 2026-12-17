import { relativeTime } from "@/lib/time";

/** "expires in 20h", "expired 3h ago", or "expiry unknown" for an invalid date. */
export function expiryLabel(expiresAt: string, now = new Date()): string {
	const expiry = Date.parse(expiresAt);
	if (Number.isNaN(expiry)) return "expiry unknown";
	return expiry <= now.getTime()
		? `expired ${relativeTime(expiresAt, now)}`
		: `expires ${relativeTime(expiresAt, now)}`;
}
