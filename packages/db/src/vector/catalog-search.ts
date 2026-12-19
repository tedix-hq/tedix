import type {
	CatalogAiSearchInstance,
	CatalogSearchOptions,
	CatalogSearchResult,
	CatalogVectorMetadata,
} from "./catalog-vector-types";

// The Workers binding rejects max_num_results above 50.
export const CATALOG_SEARCH_MAX_RESULTS = 50;

/**
 * Semantic search across catalog apps.
 * Uses AI Search hybrid retrieval (vector + keyword) with reranking.
 */
export async function searchCatalogApps(
	client: CatalogAiSearchInstance,
	query: string,
	options: CatalogSearchOptions = {},
): Promise<CatalogSearchResult[]> {
	const topK = Math.min(options.topK ?? 20, CATALOG_SEARCH_MAX_RESULTS);
	const filters = buildCatalogFilter(options);

	console.log(
		`[Catalog Vector] Searching "${query.substring(0, 80)}" topK=${topK}${filters ? `, filters: ${JSON.stringify(filters)}` : ""}`,
	);

	const result = await client.search({
		query,
		ai_search_options: {
			retrieval: {
				max_num_results: topK,
				retrieval_type: "hybrid",
				...(filters ? { filters } : {}),
			},
			reranking: { enabled: true },
		},
	});

	console.log(`[Catalog Vector] Found ${result.chunks.length} matches`);

	return result.chunks
		.filter((chunk) => chunk.item?.metadata)
		.map((chunk) => {
			const meta = chunk.item.metadata as unknown as CatalogVectorMetadata;
			return {
				id: meta.id,
				score: chunk.score,
				metadata: meta,
			};
		});
}

/** AI Search custom metadata is string-only; filter on supported fields. */
function buildCatalogFilter(
	options: CatalogSearchOptions,
): Record<string, unknown> | undefined {
	const filter: Record<string, unknown> = {};

	if (options.source) {
		filter.source = options.source;
	}
	if (options.connectorType) {
		filter.connectorType = options.connectorType;
	}

	return Object.keys(filter).length > 0 ? filter : undefined;
}
