import { MEMORY_EMBEDDING_MODEL } from "@tedix/api-contract/schemas/retrieval-models";
import type { DbClient } from "@tedix/db/client";
import { trackCoreStoreWork } from "@tedix/db/core-store/scope";
import type {
	RecallCandidate,
	RecallScope,
} from "@tedix/db/queries/memory-graph/recall-types";
import {
	rankByMeaning,
	readConfirmedMemoryVectors,
	saveMemoryVectors,
	type ConfirmedMemoryVector,
} from "@tedix/db/queries/memory-graph/semantic-recall";
import {
	admitRetrievalCall,
	recordRetrievalUsage,
	retrievalTokenEstimate,
	runOwnKeyWorkersAi,
	type RetrievalAdmissionEnv,
} from "./retrieval-model-admission";

export type SemanticRecallEnv = Partial<Pick<CloudflareEnv, "AI">> &
	Partial<RetrievalAdmissionEnv>;

const QUESTION_CHARS = 1_024;
/** Memories embedded after one search; the next search takes the rest. */
const EMBED_BATCH = 32;

/**
 * Embed texts on the route the organization's Providers choose. Residency,
 * caps and credits are checked on it first; a refusal throws before any text
 * leaves.
 */
async function embed(
	db: DbClient,
	env: RetrievalAdmissionEnv & Partial<Pick<CloudflareEnv, "AI">>,
	organizationId: string,
	texts: string[],
): Promise<number[][]> {
	const inputTokens = retrievalTokenEstimate(
		texts.reduce((sum, text) => sum + text.length, 0),
	);
	const admission = await admitRetrievalCall(env, {
		organizationId,
		surface: "memory_embedding",
		model: MEMORY_EMBEDDING_MODEL,
		inputTokens,
		tedixAccountOnly: false,
		tedixTransportAvailable: typeof env.AI?.run === "function",
	});
	const input = { text: texts };
	const startedAt = Date.now();
	try {
		const response = (
			admission.ownKey
				? await runOwnKeyWorkersAi(admission, input)
				: await env.AI!.run(MEMORY_EMBEDDING_MODEL, input)
		) as { data?: number[][] };
		if (response.data?.length !== texts.length)
			throw new Error("The embedding model returned an incomplete answer");
		return response.data;
	} finally {
		// A search must not wait for its usage row.
		trackCoreStoreWork(
			recordRetrievalUsage(
				db,
				env as Parameters<typeof recordRetrievalUsage>[1],
				admission,
				{ sent: true, inputTokens, callDurationMs: Date.now() - startedAt },
			).catch(() => undefined),
		);
	}
}

async function embedMissing(
	db: DbClient,
	env: Parameters<typeof embed>[1],
	organizationId: string,
	memories: ConfirmedMemoryVector[],
): Promise<void> {
	const missing = memories
		.filter((memory) => memory.text !== null)
		.slice(0, EMBED_BATCH);
	if (!missing.length) return;
	const vectors = await embed(
		db,
		env,
		organizationId,
		missing.map((memory) => memory.text!),
	);
	await saveMemoryVectors(
		db,
		MEMORY_EMBEDDING_MODEL,
		missing.map((memory, index) => ({ ...memory, vector: vectors[index]! })),
	);
}

/**
 * Confirmed team memories closest in meaning to the question, in whatever
 * words or language it is asked. New and edited memories are embedded after
 * the search that first meets them, so the search itself never waits for it.
 */
export async function recallByMeaning(
	db: DbClient,
	scope: RecallScope & { query: string },
	env: SemanticRecallEnv | undefined,
	budgetMs: number,
): Promise<RecallCandidate[]> {
	if (!env) return [];
	const admitted = env as Parameters<typeof embed>[1];
	const started = performance.now();
	const memories = await readConfirmedMemoryVectors(
		db,
		scope,
		MEMORY_EMBEDDING_MODEL,
		budgetMs,
	);
	if (memories.some((memory) => memory.text !== null))
		trackCoreStoreWork(
			embedMissing(db, admitted, scope.organizationId, memories).catch(
				(error) =>
					console.error("[memory.search] Embedding team memories failed", {
						organizationId: scope.organizationId,
						error: error instanceof Error ? error.name : "unknown",
					}),
			),
		);
	// No stored vector means nothing to compare with, and nothing to pay for.
	if (!memories.some((memory) => memory.vector !== null)) return [];
	if (performance.now() - started >= budgetMs) return [];
	const [question] = await embed(db, admitted, scope.organizationId, [
		scope.query.slice(0, QUESTION_CHARS),
	]);
	return rankByMeaning(question!, memories);
}
