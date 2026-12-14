/** Embeddings Cloudflare AI Search builds for tenant content and queries. */
export const AI_SEARCH_EMBEDDING_MODEL = "@cf/qwen/qwen3-vl-embedding-2b";
/** Reranks the shortlist of a memory recall. */
export const MEMORY_RERANK_MODEL = "@cf/baai/bge-reranker-base";
/**
 * Models platform retrieval features call on their own; no one selects them
 * from the model catalog.
 */
export const PLATFORM_RETRIEVAL_MODELS: readonly string[] = [
	AI_SEARCH_EMBEDDING_MODEL,
	MEMORY_RERANK_MODEL,
];
