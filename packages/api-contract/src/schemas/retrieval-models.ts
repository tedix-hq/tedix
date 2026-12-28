/** Embeddings Cloudflare AI Search builds for tenant content and queries. */
export const AI_SEARCH_EMBEDDING_MODEL = "@cf/qwen/qwen3-vl-embedding-2b";
/** Compares a question with team memories by meaning, across languages. */
export const MEMORY_EMBEDDING_MODEL = "@cf/baai/bge-m3";
/**
 * Models platform retrieval features call on their own; no one selects them
 * from the model catalog.
 */
export const PLATFORM_RETRIEVAL_MODELS: readonly string[] = [
	AI_SEARCH_EMBEDDING_MODEL,
	MEMORY_EMBEDDING_MODEL,
];
