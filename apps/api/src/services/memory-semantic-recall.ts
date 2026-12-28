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

/** How long each step of one comparison took. Never any text. */
interface MeaningSteps {
	readMs?: number;
	admitMs?: number;
	modelMs?: number;
}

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
	steps: MeaningSteps = {},
): Promise<number[][]> {
	const inputTokens = retrievalTokenEstimate(
		texts.reduce((sum, text) => sum + text.length, 0),
	);
	const askedAt = Date.now();
	const admission = await admitRetrievalCall(env, {
		organizationId,
		surface: "memory_embedding",
		model: MEMORY_EMBEDDING_MODEL,
		inputTokens,
		tedixAccountOnly: false,
		tedixTransportAvailable: typeof env.AI?.run === "function",
	});
	steps.admitMs = Date.now() - askedAt;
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
		steps.modelMs = Date.now() - startedAt;
		// A search must not wait for its usage row.
		trackCoreStoreWork(
			recordRetrievalUsage(
				db,
				env as Parameters<typeof recordRetrievalUsage>[1],
				admission,
				{ sent: true, inputTokens, callDurationMs: steps.modelMs },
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
export function recallByMeaning(
	db: DbClient,
	scope: RecallScope & { query: string },
	env: SemanticRecallEnv | undefined,
	budgetMs: number,
): Promise<RecallCandidate[]> {
	if (!env) return Promise.resolve([]);
	const steps: MeaningSteps = {};
	const startedAt = Date.now();
	const log = (outcome: string) => {
		const totalMs = Date.now() - startedAt;
		console.log(
			`[MemoryGraph.search] meaning ${JSON.stringify({
				outcome,
				inTime: totalMs < budgetMs,
				totalMs,
				...steps,
			})}`,
		);
	};
	const work = compareByMeaning(db, scope, env, budgetMs, steps);
	// The search stops waiting at its limit. The step still ends in the
	// background, so its usage is settled and its timing is logged.
	trackCoreStoreWork(
		work.then(
			(matches) => log(matches.length ? "matched" : "none"),
			(error) => log(error instanceof Error ? error.name : "unknown"),
		),
	);
	return work;
}

async function compareByMeaning(
	db: DbClient,
	scope: RecallScope & { query: string },
	env: SemanticRecallEnv,
	budgetMs: number,
	steps: MeaningSteps,
): Promise<RecallCandidate[]> {
	const admitted = env as Parameters<typeof embed>[1];
	const started = performance.now();
	const memories = await readConfirmedMemoryVectors(
		db,
		scope,
		MEMORY_EMBEDDING_MODEL,
		budgetMs,
	);
	steps.readMs = Math.round(performance.now() - started);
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
	const [question] = await embed(
		db,
		admitted,
		scope.organizationId,
		[scope.query.slice(0, QUESTION_CHARS)],
		steps,
	);
	return rankByMeaning(question!, memories);
}
