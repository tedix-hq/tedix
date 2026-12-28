/** Embeddings Cloudflare AI Search builds for tenant content and queries. */
export const AI_SEARCH_EMBEDDING_MODEL = "@cf/qwen/qwen3-vl-embedding-2b";
/**
 * Models platform retrieval features call on their own; no one selects them
 * from the model catalog.
 */
export const PLATFORM_RETRIEVAL_MODELS: readonly string[] = [
	AI_SEARCH_EMBEDDING_MODEL,
];
