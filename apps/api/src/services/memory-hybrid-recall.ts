import { MEMORY_RERANK_MODEL } from "@tedix/api-contract/schemas/retrieval-models";
import type { DbClient } from "@tedix/db/client";
import { trackCoreStoreWork } from "@tedix/db/core-store/scope";
import {
	graphRecall,
	hydrateRecall,
	temporalRecall,
} from "@tedix/db/queries/memory-graph/hybrid-recall";
import { lexicalRecall } from "@tedix/db/queries/memory-graph/lexical-recall";
import type {
	RecallCandidate,
	RecallScope,
} from "@tedix/db/queries/memory-graph/recall-types";
import type { MemoryFact } from "@tedix/db/schema/memory-facts";
import type { SearchResult } from "@tedix/api-contract/schemas/memory-graph";
import { withoutNearCopies } from "./memory-near-copies";
import {
	admitRetrievalCall,
	recordRetrievalUsage,
	retrievalTokenEstimate,
	runOwnKeyWorkersAi,
	type RetrievalAdmissionEnv,
} from "./retrieval-model-admission";

export type RecallProvenance = NonNullable<SearchResult["provenance"]>;
export type RecallArm = RecallProvenance["arms"][number]["arm"];
export interface HybridRecallResult {
	factId: string;
	fact: MemoryFact;
	score: number;
	provenance: RecallProvenance;
}
export type RecallEnvironment = Partial<Pick<CloudflareEnv, "AI">> &
	Partial<RetrievalAdmissionEnv>;
export const HYBRID_RECALL_BUDGET_MS = 750;
type RerankResponse = {
	response?: Array<{ id?: number; score?: number }>;
};
/** Admission (route, residency, caps) plus the rerank call itself. */
const RERANK_BUDGET_MS = 300;

/** Bound optional work without leaving unhandled rejections or live timers. */
export async function boundRecall<T>(
	work: () => Promise<T>,
	ms: number,
	fallback: T,
): Promise<T> {
	if (ms <= 0) return fallback;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			Promise.resolve()
				.then(work)
				.catch(() => fallback),
			new Promise<T>((resolve) => {
				timer = setTimeout(() => resolve(fallback), ms);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

/** RRF uses ranks, so BM25, similarity and decay need no shared score scale. */
export function fuseRecall(
	arms: Partial<Record<RecallArm, RecallCandidate[]>>,
): Array<{
	factId: string;
	score: number;
	provenance: RecallProvenance;
}> {
	const merged = new Map<
		string,
		{ factId: string; score: number; provenance: RecallProvenance }
	>();
	for (const arm of ["lexical", "semantic", "graph", "temporal"] as const) {
		const seen = new Set<string>();
		for (const [index, candidate] of (arms[arm] ?? []).entries()) {
			if (seen.has(candidate.factId) || !Number.isFinite(candidate.score))
				continue;
			seen.add(candidate.factId);
			const item = merged.get(candidate.factId) ?? {
				factId: candidate.factId,
				score: 0,
				provenance: { arms: [], fusionScore: 0 },
			};
			// Graph neighbors are ordered by confidence, not query relevance.
			// Keep their expansion signal without overpowering query-ranked arms.
			item.score += (arm === "graph" ? 0.5 : 1) / (60 + index + 1);
			item.provenance.fusionScore = item.score;
			item.provenance.arms.push({
				arm,
				rank: index + 1,
				score: candidate.score,
			});
			merged.set(candidate.factId, item);
		}
	}
	return [...merged.values()].sort(
		(a, b) => b.score - a.score || a.factId.localeCompare(b.factId),
	);
}

export async function recallMemoryFacts(
	db: DbClient,
	params: RecallScope & {
		query: string;
		topK?: number;
		env?: RecallEnvironment;
		budgetMs?: number;
		/** False keeps the fused order: no model call, no wait for one. */
		rerank?: boolean;
	},
): Promise<HybridRecallResult[]> {
	if (!params.query.trim()) return [];
	const end =
		performance.now() +
		Math.min(
			HYBRID_RECALL_BUDGET_MS,
			Math.max(0, params.budgetMs ?? HYBRID_RECALL_BUDGET_MS),
		);
	const left = () => Math.max(0, end - performance.now());
	const topK = Math.min(100, Math.max(1, params.topK ?? 10));
	const armBudget = Math.min(450, left());
	const [lexical, graph, temporal] = await Promise.all([
		boundRecall(
			() => lexicalRecall(db, params, params.query, armBudget),
			armBudget,
			[],
		),
		boundRecall(
			() => graphRecall(db, params, params.query, armBudget),
			armBudget,
			[],
		),
		boundRecall(
			() => temporalRecall(db, params, params.query, armBudget),
			armBudget,
			[],
		),
	]);
	const fused = fuseRecall({ lexical, graph, temporal });
	// Hydrate all arm candidates before taking the rerank shortlist: private,
	// cross-tenant or expired semantic IDs cannot displace eligible candidates.
	const hydrateBudget = Math.min(300, left());
	const facts = await boundRecall(
		() =>
			hydrateRecall(
				db,
				params,
				fused.map((item) => item.factId),
				hydrateBudget,
			),
		hydrateBudget,
		[],
	);
	const byId = new Map(facts.map((fact) => [fact.id, fact]));
	let ranked: HybridRecallResult[] = fused.flatMap((item) => {
		const fact = byId.get(item.factId);
		return fact
			? [
					{
						...item,
						fact,
						provenance: {
							...item.provenance,
							replacesFactIds: fact.replacesFactIds,
						},
					},
				]
			: [];
	});
	const ai = params.env?.AI;
	if (params.env && params.rerank !== false && ranked.length > 1) {
		const shortlist = ranked.slice(0, 30);
		const tail = ranked.slice(30);
		const reranked = await boundRecall(
			async () => {
				// The generated Cloudflare type omits `query`; the published model API
				// requires it. Keep it in the request alongside the typed contexts.
				const input = {
					query: params.query.slice(0, 1024),
					contexts: shortlist.map((item) => ({
						text: `${item.fact.summary ?? ""}\n${item.fact.content}`.slice(
							0,
							4000,
						),
					})),
					top_k: shortlist.length,
				};
				const inputTokens = retrievalTokenEstimate(
					input.query.length +
						input.contexts.reduce((sum, item) => sum + item.text.length, 0),
				);
				// The organization's Providers choose the route (its own Workers AI
				// key or Tedix's account); residency and caps are checked on that
				// route, and a refusal keeps the fused order without sending.
				const env = params.env as RetrievalAdmissionEnv;
				const admission = await admitRetrievalCall(env, {
					organizationId: params.organizationId,
					surface: "memory_rerank",
					model: MEMORY_RERANK_MODEL,
					inputTokens,
					tedixAccountOnly: false,
					tedixTransportAvailable: typeof ai?.run === "function",
				});
				if (!admission.ownKey && typeof ai?.run !== "function") return [];
				const startedAt = Date.now();
				try {
					const response: RerankResponse = admission.ownKey
						? await runOwnKeyWorkersAi<RerankResponse>(admission, input)
						: await ai!.run(MEMORY_RERANK_MODEL, input);
					return response.response;
				} finally {
					// The new order must not wait for its usage row: those writes
					// counted against the budget and most reranks ran out of it.
					trackCoreStoreWork(
						recordRetrievalUsage(
							db,
							env as Parameters<typeof recordRetrievalUsage>[1],
							admission,
							{
								sent: true,
								inputTokens,
								callDurationMs: Date.now() - startedAt,
							},
						).catch(() => undefined),
					);
				}
			},
			Math.min(RERANK_BUDGET_MS, left()),
			undefined,
		);
		if (reranked) {
			const scores = new Map<number, number>();
			for (const row of reranked) {
				if (
					typeof row.id === "number" &&
					Number.isInteger(row.id) &&
					row.id >= 0 &&
					row.id < shortlist.length &&
					typeof row.score === "number" &&
					Number.isFinite(row.score)
				)
					scores.set(row.id, row.score);
			}
			// An incomplete response must not silently discard RRF candidates.
			if (scores.size === shortlist.length) {
				ranked = shortlist
					.map((item, index) => ({
						...item,
						provenance: { ...item.provenance, rerankScore: scores.get(index)! },
					}))
					.sort(
						(a, b) =>
							b.provenance.rerankScore! - a.provenance.rerankScore! ||
							b.score - a.score,
					);
				ranked.push(...tail);
			}
		}
	}
	// Hydration has already dropped what the asker may not read.
	return withoutNearCopies(ranked, (item) => item.fact.content, topK);
}
