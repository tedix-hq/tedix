// Public catalog reads share main D1 with the app. A visitor typing into the
// site search sends a request per keystroke and retries failures; on
// 24 Nov 2026 one visitor throttled D1 for everyone. Repeats are served from
// the edge cache (for as long as each response's Cache-Control allows) and
// identical concurrent requests share one read via a plain-data snapshot so
// each request constructs its own Response stream in its own I/O context.
type CachedCatalogSnapshot = {
	body: ArrayBuffer | null;
	status: number;
	statusText: string;
	headers: [string, string][];
};

const catalogInFlight = new Map<string, Promise<CachedCatalogSnapshot>>();

function responseFromSnapshot(snapshot: CachedCatalogSnapshot): Response {
	return new Response(snapshot.body === null ? null : snapshot.body.slice(0), {
		status: snapshot.status,
		statusText: snapshot.statusText,
		headers: snapshot.headers,
	});
}

export async function cachedCatalogResponse(
	url: URL,
	build: () => Promise<Response>,
): Promise<Response> {
	const key = url.toString();
	const cache = (globalThis as { caches?: { default?: Cache } }).caches
		?.default;
	const hit = await cache?.match(key).catch(() => undefined);
	if (hit) return hit;
	let pending = catalogInFlight.get(key);
	if (!pending) {
		const run = (async (): Promise<CachedCatalogSnapshot> => {
			const response = await build();
			const body =
				response.status === 204 || response.status === 304
					? null
					: await response.arrayBuffer();
			const snapshot: CachedCatalogSnapshot = {
				body,
				status: response.status,
				statusText: response.statusText,
				headers: Array.from(response.headers.entries()),
			};
			if (response.ok) {
				await cache
					?.put(key, responseFromSnapshot(snapshot))
					.catch(() => undefined);
			}
			return snapshot;
		})();
		pending = run.finally(() => {
			if (catalogInFlight.get(key) === pending) {
				catalogInFlight.delete(key);
			}
		});
		catalogInFlight.set(key, pending);
	}
	return responseFromSnapshot(await pending);
}
