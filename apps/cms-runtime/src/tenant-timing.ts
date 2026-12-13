/**
 * Parent-side spans for one request.
 *
 * The tenant isolate reports its own Server-Timing (`rt.*`, `render`, `db.*`),
 * which does not cover the parent: a request can spend most of its wall time
 * in `env.LOADER.get()`'s factory (hundreds of R2 module reads) while the inner
 * worker reports a short render. `loader.factory`
 * appearing at all means the Worker Loader cache missed and the bundle was
 * re-fetched — that is the signal to look at, not just its duration.
 */
export type ParentSpans = { [name: string]: number };

export async function span<T>(
	spans: ParentSpans,
	name: string,
	fn: () => Promise<T>,
): Promise<T> {
	const started = Date.now();
	try {
		return await fn();
	} finally {
		spans[name] = (spans[name] ?? 0) + (Date.now() - started);
	}
}

export function parentServerTiming(spans: ParentSpans): string | null {
	const entries = Object.entries(spans);
	if (entries.length === 0) return null;
	return entries
		.map(([name, dur]) => `tedix_${name};dur=${dur}`)
		.join(", ")
		.replaceAll(".", "_");
}
