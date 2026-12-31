import { relativeTime } from "@/lib/time";

/** "expires in 20h", "expires in under a minute", "expired 3h ago", or "expiry unknown" for an invalid date. */
export function expiryLabel(expiresAt: string, now = new Date()): string {
	const expiry = Date.parse(expiresAt);
	if (Number.isNaN(expiry)) return "expiry unknown";
	const left = expiry - now.getTime();
	// "expires just now" would read as already over.
	if (left > 0 && left < 60_000) return "expires in under a minute";
	return expiry <= now.getTime()
		? `expired ${relativeTime(expiresAt, now)}`
		: `expires ${relativeTime(expiresAt, now)}`;
}
