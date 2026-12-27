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
	recallByMeaning,
	type SemanticRecallEnv,
} from "./memory-semantic-recall";

export type RecallProvenance = NonNullable<SearchResult["provenance"]>;
export type RecallArm = RecallProvenance["arms"][number]["arm"];
export interface HybridRecallResult {
	factId: string;
	fact: MemoryFact;
	score: number;
	provenance: RecallProvenance;
}
export type RecallEnvironment = SemanticRecallEnv;
export const HYBRID_RECALL_BUDGET_MS = 750;
/** Admission (route, residency, caps) plus embedding the question. */
const SEMANTIC_BUDGET_MS = 400;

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
	const semanticBudget = Math.min(SEMANTIC_BUDGET_MS, armBudget);
	const [lexical, graph, temporal, semantic] = await Promise.all([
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
		boundRecall(
			() => recallByMeaning(db, params, params.env, semanticBudget),
			semanticBudget,
			[],
		),
	]);
	const fused = fuseRecall({ lexical, semantic, graph, temporal });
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
	const ranked: HybridRecallResult[] = fused.flatMap((item) => {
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
	// Hydration has already dropped what the asker may not read.
	return withoutNearCopies(ranked, (item) => item.fact.content, topK);
}
