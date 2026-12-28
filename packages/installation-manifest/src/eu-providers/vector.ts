import { type AdapterContext, euFetch, resolveEuRoute } from "./catalog";

export interface EuVectorMatch {
	id: string;
	score: number;
	metadata?: Record<string, unknown>;
}

/**
 * Stand-in for a Vectorize index, backed by an EU-hosted or self-hosted
 * Qdrant-compatible REST service. The entry's `resource` is the collection.
 */
export function createEuVectorIndex(context: AdapterContext) {
	const route = () =>
		resolveEuRoute(
			context.catalog,
			"vector",
			context.secrets,
			(context.now ?? Date.now)(),
			{ resource: true },
		);
	const call = async (path: string, body: unknown, method = "POST") => {
		const r = route();
		const response = await euFetch(
			context,
			r,
			`/collections/${encodeURIComponent(r.entry.resource!)}${path}`,
			{
				method,
				headers: { "api-key": r.apiKey, "content-type": "application/json" },
				body: JSON.stringify(body),
			},
		);
		if (!response.ok)
			throw new Error(`EU vector provider returned HTTP ${response.status}`);
		return response.json() as Promise<{ result?: unknown }>;
	};
	return {
		async upsert(
			vectors: {
				id: string;
				values: number[];
				metadata?: Record<string, unknown>;
			}[],
		) {
			await call(
				"/points?wait=true",
				{
					points: vectors.map((v) => ({
						id: v.id,
						vector: v.values,
						payload: v.metadata ?? {},
					})),
				},
				"PUT",
			);
			return { count: vectors.length };
		},
		async query(
			vector: number[],
			options: { topK?: number } = {},
		): Promise<{ matches: EuVectorMatch[]; count: number }> {
			const data = await call("/points/search", {
				vector,
				limit: options.topK ?? 5,
				with_payload: true,
			});
			const hits = (data.result ?? []) as {
				id: string;
				score: number;
				payload?: Record<string, unknown>;
			}[];
			return {
				matches: hits.map((h) => ({
					id: String(h.id),
					score: h.score,
					...(h.payload ? { metadata: h.payload } : {}),
				})),
				count: hits.length,
			};
		},
	};
}
