import { retryAbandonedLoad } from "./lib/request-owned-load";
import { withCacheReadBudget } from "./lib/step-budget";
import { isRetryableUpstreamError } from "./upstream";

/** A cached session older than this is checked again after the request. */
export const EXTERNAL_AGENT_SESSION_REVALIDATE_MS = 5_000;
/** Stop serving a session whose checks have failed for this long. */
export const EXTERNAL_AGENT_SESSION_MAX_AGE_MS = 300_000;
const MAX_ENTRIES = 500;
/** A check still pending after this no longer blocks a new one. */
const PENDING_STALE_MS = 30_000;
/** A colo cache read is far cheaper than the API check it fronts. */
const SHARED_READ_BUDGET_MS = 1_000;

type Entry = {
	value?: unknown;
	validatedAt: number;
	pending?: Promise<unknown>;
	pendingSince?: number;
};

type Checked<T> = { value: T; validatedAt: number };

/**
 * The last successful check of the same inputs, shared by the isolates of a
 * colo. A new isolate otherwise waits on apps/api: on 21 Dec 2026 a session
 * already in use reached the API 8.5 s after its check started and missed the
 * 10 s budget. Reads and writes are fail-open; a refusal deletes the entry.
 */
export interface ExternalAgentSessionSharedStore {
	read(key: string): Promise<Checked<unknown> | null>;
	write(key: string, checked: Checked<unknown>): Promise<void>;
	remove(key: string): Promise<void>;
}

const entries = new Map<string, Entry>();

/**
 * Answer an external-agent session check from the last successful check of
 * the same inputs, so the API round trip stays off the request. A cached
 * answer older than {@link EXTERNAL_AGENT_SESSION_REVALIDATE_MS} is checked
 * again in the background; a definite refusal (revoked, inactive or
 * mismatched session) drops it, so the next request is refused. An isolate
 * with no answer of its own first reads the colo's shared answer, under the
 * same age and revalidation rules. Without a usable answer the caller waits
 * for the check, which keeps running after a timed-out request and fills the
 * cache for its retry; `onLive` is called first, so the caller can give that
 * wait a longer budget.
 */
export function readExternalAgentSessionAuth<T>(
	key: string,
	load: () => Promise<T>,
	waitUntil: (promise: Promise<unknown>) => void,
	onLive?: () => void,
	shared: ExternalAgentSessionSharedStore | null = cacheApiSessionStore(),
): Promise<T> {
	const now = Date.now();
	const entry = entries.get(key);
	const pending =
		entry?.pending && now - (entry.pendingSince ?? 0) < PENDING_STALE_MS
			? entry.pending
			: undefined;
	const live = () =>
		load().then((value) => {
			const checked = { value, validatedAt: Date.now() };
			if (shared) waitUntil(shared.write(key, checked).catch(() => {}));
			return checked;
		});
	if (
		entry?.value !== undefined &&
		now - entry.validatedAt < EXTERNAL_AGENT_SESSION_MAX_AGE_MS
	) {
		if (
			!pending &&
			now - entry.validatedAt >= EXTERNAL_AGENT_SESSION_REVALIDATE_MS
		) {
			waitUntil(check(key, live, shared, waitUntil).catch(() => {}));
		}
		return Promise.resolve(entry.value as T);
	}
	onLive?.();
	const start = () => {
		let revalidateShared = false;
		const started = check(
			key,
			shared
				? async () => {
						const hit = await shared.read(key).catch(() => null);
						const age = hit ? Date.now() - hit.validatedAt : Infinity;
						if (!hit || age >= EXTERNAL_AGENT_SESSION_MAX_AGE_MS) return live();
						revalidateShared = age >= EXTERNAL_AGENT_SESSION_REVALIDATE_MS;
						return hit as Checked<T>;
					}
				: live,
			shared,
			waitUntil,
		);
		waitUntil(
			started.then(
				() =>
					revalidateShared
						? check(key, live, shared, waitUntil).catch(() => {})
						: undefined,
				() => {},
			),
		);
		return started;
	};
	if (!pending) return start();
	return retryAbandonedLoad(
		() => pending as Promise<T>,
		() => {
			const current = entries.get(key);
			if (current?.pending === pending) {
				delete current.pending;
				delete current.pendingSince;
			}
			if (
				current?.value !== undefined &&
				Date.now() - current.validatedAt < EXTERNAL_AGENT_SESSION_MAX_AGE_MS
			)
				return Promise.resolve(current.value as T);
			return (current?.pending as Promise<T> | undefined) ?? start();
		},
	);
}

function check<T>(
	key: string,
	load: () => Promise<Checked<T>>,
	shared: ExternalAgentSessionSharedStore | null,
	waitUntil: (promise: Promise<unknown>) => void,
): Promise<T> {
	const pending: Promise<T> = Promise.resolve()
		.then(load)
		.then(
			({ value, validatedAt }) => {
				if (entries.get(key)?.pending === pending) {
					entries.delete(key);
					entries.set(key, { value, validatedAt });
					while (entries.size > MAX_ENTRIES)
						entries.delete(entries.keys().next().value!);
				}
				return value;
			},
			(error: unknown) => {
				const retryable = isRetryableUpstreamError(error);
				if (!retryable && shared) waitUntil(shared.remove(key).catch(() => {}));
				const current = entries.get(key);
				if (current?.pending === pending) {
					if (current.value === undefined || !retryable) entries.delete(key);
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

async function sharedRequest(key: string): Promise<Request> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(key),
	);
	const hex = Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	return new Request(
		`https://external-agent-session.mcp.tedix.internal/v1/${hex}`,
	);
}

function cacheApiSessionStore(): ExternalAgentSessionSharedStore | null {
	if (typeof caches === "undefined" || !caches.default) return null;
	const cache = caches.default;
	return {
		read: (key) =>
			withCacheReadBudget(
				"external_agent_session_shared_read",
				async () => {
					const hit = await cache.match(await sharedRequest(key));
					if (!hit) return null;
					const body = (await hit.json()) as Partial<
						Checked<unknown> & { key: string }
					>;
					return body.key === key &&
						typeof body.validatedAt === "number" &&
						body.value !== undefined
						? { value: body.value, validatedAt: body.validatedAt }
						: null;
				},
				undefined,
				"warn",
				undefined,
				"match",
				undefined,
				SHARED_READ_BUDGET_MS,
			),
		write: async (key, checked) => {
			await cache.put(
				await sharedRequest(key),
				Response.json(
					{ key, ...checked },
					{
						headers: {
							"Cache-Control": `max-age=${EXTERNAL_AGENT_SESSION_MAX_AGE_MS / 1000}`,
						},
					},
				),
			);
		},
		remove: async (key) => {
			await cache.delete(await sharedRequest(key));
		},
	};
}

export function clearExternalAgentSessionCacheForTest(): void {
	entries.clear();
}
