import { relativeTime } from "@/lib/time";
import { germanCopy } from "@/shared/os-copy-de";

/** "expires in 20h", "expires in under a minute", "expired 3h ago", or "expiry unknown" for an invalid date. */
export function expiryLabel(expiresAt: string, now = new Date()): string {
	const expiry = Date.parse(expiresAt);
	if (Number.isNaN(expiry))
		return germanCopy("expiry unknown", "Ablaufzeit unbekannt");
	const left = expiry - now.getTime();
	// "expires just now" would read as already over.
	if (left > 0 && left < 60_000)
		return germanCopy(
			"expires in under a minute",
			"läuft in weniger als einer Minute ab",
		);
	const time = relativeTime(expiresAt, now);
	return expiry <= now.getTime()
		? germanCopy(`expired ${time}`, `${time} abgelaufen`)
		: germanCopy(`expires ${time}`, `läuft ${time} ab`);
}
