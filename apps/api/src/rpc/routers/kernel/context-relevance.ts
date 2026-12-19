import {
	RENDER_FACTS_CAP,
	RENDER_RATIONALE_CAP,
	RENDER_TEDIS_CAP,
	RENDER_WORKFLOWS_CAP,
} from "./context-render";
import type {
	AssembleHomeContextOptions,
	KernelContext,
} from "./context-types";
import { rerankContextCandidates } from "./jev-context-ranking";
import { rankByQueryRelevance } from "./query-relevance";

/**
 * Hard bound on the candidate-ranking wave (workflows, tedis, memory). The Jev
 * call itself is bounded at 2 s, but anything feeding or wrapping it that
 * hangs would stall the turn before its route call; past this budget the
 * lexical orders are used and the overrun is logged.
 */
const CONTEXT_RANKING_BUDGET_MS = 3_000;

/**
 * Default critical-path wait for the ranking wave on a Home route pass: `0`
 * skips the Jev reranks (lexical candidate order). Measured 2026-10-12 (Work
 * 4cd15490): with the reranks the wave cost 1.35-1.65 s per turn (two
 * ~150 ms Jev requests wrapped in rate lookups, billing admission and cost
 * writes); skipping them took server first token from p50 6-7.7 s to 4.7 s
 * with identical answers and routes on the fixed question set. The tedi and
 * workflow inventories are capped and slug-sorted anyway; only the memory
 * tail order changes. A per-request `rankingBudgetMs` still turns it on.
 */
const HOME_ROUTE_RANKING_BUDGET_MS = 0;

/** Resolve `work` or, after `budgetMs`, `fallback()`; the work keeps running. */
async function withRankingBudget<T>(
	work: Promise<T>,
	budgetMs: number,
	fallback: () => T,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<T>((resolve) => {
		timer = setTimeout(() => resolve(fallback()), budgetMs);
	});
	try {
		return await Promise.race([work, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

export async function rankHomeContextCandidates(
	workflowCatalog: KernelContext["workflows"],
	tedis: KernelContext["tedis"],
	blendedFacts: { id: string; text: string; confidence?: number }[],
	rationale: KernelContext["rationale"],
	operatorMessage: string | undefined,
	opts: AssembleHomeContextOptions | undefined,
) {
	// Query-scoped slot filling: when an inventory outgrows its fixed render
	// slots, rank candidates by relevance to this turn's operator message and
	// let the top-K fill the same bounded slots. Ties preserve the source order,
	// so a message with no lexical signal degrades to today's exact behavior.
	const lexicalWorkflows = rankByQueryRelevance(
		workflowCatalog,
		operatorMessage,
		(workflow) => `${workflow.slug} ${workflow.title}`,
	);
	const lexicalTedis =
		tedis.length > RENDER_TEDIS_CAP
			? rankByQueryRelevance(
					tedis,
					operatorMessage,
					(tedi) =>
						`${tedi.slug} ${tedi.name} ${tedi.role ?? ""} ${tedi.capability ? `${tedi.capability.apps.join(" ")} ${tedi.capability.skills.join(" ")} ${tedi.capability.scopeGroups.join(" ")}` : ""}`,
				)
			: tedis;
	// One paid judgment covers both oversubscribed memory sections. Keep the
	// canonical D1/Agent Memory ordering unless finite prompt slots would drop
	// candidates; the model can only permute facts that passed D1 hydration and
	// rationale from this organization's read. A failed/denied judgment keeps
	// those exact source orders. The recall budget is already resolved above
	// and is never extended by this independent, concurrent ranking pass.
	const memoryCandidates = [
		...(blendedFacts.length > RENDER_FACTS_CAP
			? blendedFacts.map((fact) => ({
					kind: "fact" as const,
					id: `fact:${fact.id}`,
					description: `Fact: ${fact.text}`,
					fact,
				}))
			: []),
		...(rationale.length > RENDER_RATIONALE_CAP
			? rationale.map((record, index) => ({
					kind: "outcome" as const,
					id: `outcome:${index}`,
					description: `Prior action: ${record.action}; outcome: ${record.outcome ?? "unknown"}; category: ${record.category ?? "unknown"}`,
					record,
				}))
			: []),
	];

	// Ranking is an enrichment, never a dependency: the whole wave gets a hard
	// bound and falls back to the lexical orders. One stalled turn waited 56 s
	// here before its route call (Work f9861b56).
	const rankingStartedAtMs = Date.now();
	let rankingTimedOut = false;
	// A per-request budget can turn ranking on but never past the hard bound.
	const rankingBudgetMs = Math.min(
		opts?.rankingBudgetMs ?? HOME_ROUTE_RANKING_BUDGET_MS,
		CONTEXT_RANKING_BUDGET_MS,
	);
	const rankingSkipped = rankingBudgetMs <= 0;
	const [workflowOrder, rankedTedis, rankedMemory] = rankingSkipped
		? [lexicalWorkflows, lexicalTedis, memoryCandidates]
		: await withRankingBudget(
				Promise.all([
					lexicalWorkflows.length > RENDER_WORKFLOWS_CAP
						? rerankContextCandidates(
								lexicalWorkflows,
								operatorMessage,
								"workflow",
								(workflow) => ({
									id: workflow.slug,
									description: `${workflow.slug} ${workflow.title}`,
								}),
								opts?.candidateRanker,
							)
						: Promise.resolve(lexicalWorkflows),
					tedis.length > RENDER_TEDIS_CAP
						? rerankContextCandidates(
								lexicalTedis,
								operatorMessage,
								"tedi",
								(tedi) => ({
									id: tedi.id,
									description: `${tedi.slug} ${tedi.name} ${tedi.role ?? ""} ${tedi.capability?.skills.join(" ") ?? ""}`,
								}),
								opts?.candidateRanker,
							)
						: Promise.resolve(lexicalTedis),
					memoryCandidates.length > 1
						? rerankContextCandidates(
								memoryCandidates,
								operatorMessage,
								"memory",
								(candidate) => ({
									id: candidate.id,
									description: candidate.description,
								}),
								opts?.candidateRanker,
							)
						: Promise.resolve(memoryCandidates),
				]),
				rankingBudgetMs,
				() => {
					rankingTimedOut = true;
					console.warn({
						component: "kernel.context",
						event: "ranking_budget_exceeded",
						budgetMs: rankingBudgetMs,
					});
					return [lexicalWorkflows, lexicalTedis, memoryCandidates] as const;
				},
			);
	const rankingMs = Date.now() - rankingStartedAtMs;
	const rankedWorkflows = workflowOrder.slice(0, RENDER_WORKFLOWS_CAP);
	const rankedFacts =
		blendedFacts.length > RENDER_FACTS_CAP
			? rankedMemory.flatMap((candidate) =>
					candidate.kind === "fact" ? [candidate.fact] : [],
				)
			: blendedFacts;
	const rankedRationale =
		rationale.length > RENDER_RATIONALE_CAP
			? rankedMemory.flatMap((candidate) =>
					candidate.kind === "outcome" ? [candidate.record] : [],
				)
			: rationale;
	return {
		rankedWorkflows,
		rankedTedis,
		rankedFacts,
		rankedRationale,
		rankingMs,
		rankingTimedOut,
		rankingSkipped,
	};
}
