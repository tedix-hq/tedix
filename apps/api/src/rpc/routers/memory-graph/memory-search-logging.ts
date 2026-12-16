import type { BaseContext } from "../../orpc";

export function getHeader(
	context: BaseContext,
	name: string,
): string | undefined {
	return (
		context.headers.get(name) ??
		context.headers.get(name.toLowerCase()) ??
		undefined
	);
}

export function logMemorySearch(
	context: BaseContext,
	event: "start" | "complete",
	payload: Record<string, unknown>,
) {
	if (event === "start" && context.env.ENVIRONMENT !== "development") return;
	console.log(`[MemoryGraph.search] ${event} ${JSON.stringify(payload)}`);
}

/**
 * Stable, non-reversible short hash (djb2) for grouping identical retrieval
 * queries on the runtime spine WITHOUT persisting the raw query text.
 */

export /**
 * Stable, non-reversible short hash (djb2) for grouping identical retrieval
 * queries on the runtime spine WITHOUT persisting the raw query text.
 */
function cheapHash(s: string): string {
	let h = 5381;
	for (let i = 0; i < s.length; i++) {
		h = ((h << 5) + h + s.charCodeAt(i)) | 0;
	}
	return (h >>> 0).toString(16);
}

export async function measureSearchPhase<T>(
	timings: Record<string, number>,
	name: string,
	fn: () => Promise<T>,
): Promise<T> {
	const startedAt = Date.now();
	try {
		return await fn();
	} finally {
		timings[name] = Date.now() - startedAt;
	}
}
