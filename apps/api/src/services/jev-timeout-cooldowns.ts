/**
 * After a provider timeout, the same purpose skips dispatch for this long and
 * reports `skipped_recent_timeout`. A slow provider then costs one wait per
 * isolate and window, not one per call, and no in-flight call is aborted.
 */
const TIMEOUT_COOLDOWN_MS = 30_000;
const MAX_COOLDOWN_ENTRIES = 64;
const timeoutCooldowns = new Map<string, number>();

export function cooldownKey(
	organizationId: string,
	source: string,
	model: string | undefined,
	transport: string,
) {
	return `${organizationId}|${source}|${model ?? "default"}|${transport}`;
}

export function inCooldown(key: string, now: number) {
	const until = timeoutCooldowns.get(key);
	if (until === undefined) return false;
	if (until > now) return true;
	timeoutCooldowns.delete(key);
	return false;
}

export function startCooldown(key: string, now: number) {
	if (timeoutCooldowns.size >= MAX_COOLDOWN_ENTRIES)
		for (const [entry, until] of timeoutCooldowns)
			if (until <= now) timeoutCooldowns.delete(entry);
	if (timeoutCooldowns.size >= MAX_COOLDOWN_ENTRIES)
		timeoutCooldowns.delete(timeoutCooldowns.keys().next().value!);
	timeoutCooldowns.set(key, now + TIMEOUT_COOLDOWN_MS);
}

/** Test seam: forget recorded timeouts. */
export function resetJevTimeoutCooldowns() {
	timeoutCooldowns.clear();
}
