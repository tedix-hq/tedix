/** Embeddings Cloudflare AI Search builds for tenant content and queries. */
export const AI_SEARCH_EMBEDDING_MODEL = "@cf/qwen/qwen3-vl-embedding-2b";
/** Reranks the shortlist of a memory recall. */
export const MEMORY_RERANK_MODEL = "@cf/baai/bge-reranker-base";
/**
 * Identifies Cloudflare Agent Memory's managed model for attribution. The
 * service names neither its model nor its usage, so this id stands for the
 * whole `remember` call and is priced by a governed rate when one exists.
 */
export const AGENT_MEMORY_MANAGED_MODEL = "cloudflare/agent-memory";
/**
 * Models platform retrieval features call on their own; no one selects them
 * from the model catalog.
 */
export const PLATFORM_RETRIEVAL_MODELS: readonly string[] = [
	AI_SEARCH_EMBEDDING_MODEL,
	MEMORY_RERANK_MODEL,
	AGENT_MEMORY_MANAGED_MODEL,
];
