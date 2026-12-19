/**
 * Structural subset of the Workers AI Search instance binding.
 * The shared database package does not depend on Workers runtime types.
 */
export interface CatalogAiSearchInstance {
	search(params: CatalogAiSearchRequest): Promise<CatalogAiSearchResponse>;
	info(): Promise<{
		custom_metadata?: Array<{ field_name?: string; data_type?: string }>;
	}>;
	update(config: {
		custom_metadata?: Array<{ field_name: string; data_type: "text" }>;
	}): Promise<unknown>;
	items: {
		upload(
			name: string,
			content: string,
			options?: { metadata?: Record<string, string> },
		): Promise<{ id: string; key: string; status: string }>;
		uploadAndPoll(
			name: string,
			content: string,
			options?: {
				metadata?: Record<string, string>;
				pollIntervalMs?: number;
				timeoutMs?: number;
			},
		): Promise<{ id: string; key: string; status: string }>;
		delete(itemId: string): Promise<void>;
		list(params?: {
			page?: number;
			per_page?: number;
			search?: string;
		}): Promise<{
			result: Array<{ id: string; key: string; status: string }>;
			result_info?: { total_count: number };
		}>;
	};
}

/** Structural subset of the Workers AI Search namespace binding. */
export interface CatalogAiSearchNamespace {
	get(name: string): CatalogAiSearchInstance;
	create(config: {
		id: string;
		custom_metadata?: Array<{ field_name: string; data_type: "text" }>;
		[key: string]: unknown;
	}): Promise<CatalogAiSearchInstance>;
}

/** Search request — accepts either query string or messages array */
type CatalogAiSearchRequest =
	| {
			query: string;
			messages?: never;
			ai_search_options?: CatalogAiSearchOptionsInput;
	  }
	| {
			query?: never;
			messages: Array<{ role: string; content: string | null }>;
			ai_search_options?: CatalogAiSearchOptionsInput;
	  };

/** Subset of AI Search options used by catalog search */
interface CatalogAiSearchOptionsInput {
	retrieval?: {
		max_num_results?: number;
		filters?: Record<string, unknown>;
		retrieval_type?: "vector" | "keyword" | "hybrid";
		[key: string]: unknown;
	};
	reranking?: { enabled?: boolean; [key: string]: unknown };
	[key: string]: unknown;
}

/** Search response shape from AI Search */
interface CatalogAiSearchResponse {
	search_query: string;
	chunks: Array<{
		id: string;
		type: string;
		score: number;
		text: string;
		item: {
			timestamp?: number;
			key: string;
			metadata?: Record<string, unknown>;
		};
	}>;
}

/** Metadata stored with each document in AI Search */
export type CatalogVectorMetadata = Record<string, string> & {
	id: string;
	slug: string;
	name: string;
	source: string;
	connectorType: string;
};

/** Result from a catalog semantic search */
export interface CatalogSearchResult {
	id: string;
	score: number;
	metadata: CatalogVectorMetadata;
}

/** Options for catalog search */
export interface CatalogSearchOptions {
	/** Filter by source (e.g., "chatgpt", "claude") */
	source?: string;
	/** Filter by connector type */
	connectorType?: string;
	/** Maximum results to return */
	topK?: number;
}

/** Input for upserting a catalog app to the search index */
export interface CatalogAppVectorInput {
	id: string;
	slug?: string | null;
	name: string;
	description?: string | null;
	modelDescription?: string | null;
	developer?: string | null;
	category?: string | null;
	categories?: string[] | null;
	keywordsForDiscovery?: string[] | null;
	keywordsForTriggering?: string[] | null;
	seoDescription?: string | null;
	healthStatus?: string | null;
	mcpToolCount?: number | null;
	mcpEndpointNormalized?: string | null;
	source?: string | null;
	connectorType: string;
	hasWrites?: boolean | null;
	hasInteractive?: boolean | null;
}
