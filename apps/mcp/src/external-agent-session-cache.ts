import { isRetryableUpstreamError } from "./upstream";

/** A cached session older than this is checked again after the request. */
export const EXTERNAL_AGENT_SESSION_REVALIDATE_MS = 5_000;
/** Stop serving a session whose checks have failed for this long. */
export const EXTERNAL_AGENT_SESSION_MAX_AGE_MS = 300_000;
const MAX_ENTRIES = 500;
/** A check still pending after this no longer blocks a new one. */
const PENDING_STALE_MS = 30_000;

type Entry = {
	value?: unknown;
	validatedAt: number;
	pending?: Promise<unknown>;
	pendingSince?: number;
};

const entries = new Map<string, Entry>();

/**
 * Answer an external-agent session check from the last successful check of
 * the same inputs, so the API round trip stays off the request. A cached
 * answer older than {@link EXTERNAL_AGENT_SESSION_REVALIDATE_MS} is checked
 * again in the background; a definite refusal (revoked, inactive or
 * mismatched session) drops it, so the next request is refused. Without a
 * usable answer the caller waits for the check, which keeps running after a
 * timed-out request and fills the cache for its retry; `onLive` is called
 * first, so the caller can give that wait a longer budget.
 */
export function readExternalAgentSessionAuth<T>(
	key: string,
	load: () => Promise<T>,
	waitUntil: (promise: Promise<unknown>) => void,
	onLive?: () => void,
): Promise<T> {
	const now = Date.now();
	const entry = entries.get(key);
	const pending =
		entry?.pending && now - (entry.pendingSince ?? 0) < PENDING_STALE_MS
			? entry.pending
			: undefined;
	if (
		entry?.value !== undefined &&
		now - entry.validatedAt < EXTERNAL_AGENT_SESSION_MAX_AGE_MS
	) {
		if (
			!pending &&
			now - entry.validatedAt >= EXTERNAL_AGENT_SESSION_REVALIDATE_MS
		) {
			waitUntil(check(key, load).catch(() => {}));
		}
		return Promise.resolve(entry.value as T);
	}
	onLive?.();
	if (pending) return pending as Promise<T>;
	const started = check(key, load);
	waitUntil(started.catch(() => {}));
	return started;
}

function check<T>(key: string, load: () => Promise<T>): Promise<T> {
	const pending = Promise.resolve()
		.then(load)
		.then(
			(value) => {
				if (entries.get(key)?.pending === pending) {
					entries.delete(key);
					entries.set(key, { value, validatedAt: Date.now() });
					while (entries.size > MAX_ENTRIES)
						entries.delete(entries.keys().next().value!);
				}
				return value;
			},
			(error: unknown) => {
				const current = entries.get(key);
				if (current?.pending === pending) {
					if (current.value === undefined || !isRetryableUpstreamError(error))
						entries.delete(key);
					else {
						delete current.pending;
						delete current.pendingSince;
					}
				}
				throw error;
			},
		);
	const current = entries.get(key);
	const pendingSince = Date.now();
	if (current) Object.assign(current, { pending, pendingSince });
	else entries.set(key, { validatedAt: 0, pending, pendingSince });
	return pending;
}

export function clearExternalAgentSessionCacheForTest(): void {
	entries.clear();
}
