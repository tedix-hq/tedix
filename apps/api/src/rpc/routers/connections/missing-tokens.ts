import type { BaseContext } from "../../orpc";

/**
 * Apps Descope recently had no token for, for one account. Every page of
 * Tedix OS reads a person's accounts, and asking Descope once per app each
 * time passed its rate limit. One edge location shares the record.
 */
export async function recallMissingTokens(
	context: Pick<BaseContext, "waitUntil">,
	account: string,
	keepSeconds: number,
) {
	const edge = typeof caches === "undefined" ? undefined : caches.default;
	const key = new Request(
		`https://missing-tokens.invalid/${encodeURIComponent(account)}`,
	);
	const stored = await edge
		?.match(key)
		.then((hit) => hit?.json<Record<string, number>>())
		// Without the record, every app is asked for again.
		.catch(() => undefined);
	const until = new Map(Object.entries(stored ?? {}));
	let changed = false;
	return {
		has: (appId: string) => (until.get(appId) ?? 0) > Date.now(),
		add(appId: string) {
			until.set(appId, Date.now() + keepSeconds * 1000);
			changed = true;
		},
		save() {
			if (!edge || !changed || !context.waitUntil) return;
			context.waitUntil(
				edge
					.put(
						key,
						Response.json(Object.fromEntries(until), {
							headers: { "Cache-Control": `max-age=${keepSeconds}` },
						}),
					)
					.catch(() => undefined),
			);
		},
	};
}
