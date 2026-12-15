import { relativeTime } from "@/lib/time";

/** "expires in 20h", or "expired 3h ago" once the window has passed. */
export function expiryLabel(expiresAt: string, now = new Date()): string {
	return Date.parse(expiresAt) <= now.getTime()
		? `expired ${relativeTime(expiresAt, now)}`
		: `expires ${relativeTime(expiresAt, now)}`;
}
