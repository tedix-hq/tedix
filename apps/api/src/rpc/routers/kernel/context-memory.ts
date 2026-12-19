import type { DbClient } from "@tedix/db/client";
import { listRecentPeopleFacts } from "@tedix/db/queries/memory-entity-resolution-reads";
import { getTopPlatformFacts } from "@tedix/db/queries/memory-graph/platform-facts";
import { isMemorySearchFactEligible } from "../../../services/memory-search-filter";
import { recallContextMemoryFacts } from "../../../services/memory-context-recall";
import { safeRead } from "./context-app-capabilities";

const RELEVANCE_RECALL_TOP_K = 6;
const RELEVANCE_RECALL_MIN_CONFIDENCE = 0.3;
/**
 * Bound for the D1 recall ranked against the current message. It runs in the
 * first read wave, so it only extends assembly when every other read is faster.
 */
const MESSAGE_RECALL_BUDGET_MS = 400;

const FACTS_LIMIT = 20;
type FlatFact = { id: string; text: string; confidence?: number };

export function readRecentPeopleFacts(
	db: DbClient,
	organizationId: string,
	now?: () => number,
) {
	return safeRead(
		() =>
			listRecentPeopleFacts(db, {
				organizationId,
				since: new Date(
					(now?.() ?? Date.now()) - 7 * 24 * 60 * 60 * 1000,
				).toISOString(),
			}),
		[],
		"facts",
	);
}

export function readMessageFacts(
	db: DbClient,
	organizationId: string,
	operatorMessage: string | undefined,
): Promise<FlatFact[]> {
	// Rank canonical D1 memory against this message: BM25, entity and calendar
	// arms answer in milliseconds, so an exact topic or date cue reaches the
	// prompt on the turn it is asked.
	return operatorMessage?.trim()
		? safeRead(
				async () =>
					(
						await recallContextMemoryFacts(db, {
							organizationId,
							query: operatorMessage,
							topK: RELEVANCE_RECALL_TOP_K,
							budgetMs: MESSAGE_RECALL_BUDGET_MS,
							minConfidence: RELEVANCE_RECALL_MIN_CONFIDENCE,
						})
					)
						.filter(({ fact }) =>
							isMemorySearchFactEligible(fact, {
								orgId: organizationId,
								minConfidence: RELEVANCE_RECALL_MIN_CONFIDENCE,
							}),
						)
						.map(({ fact }) => ({
							id: fact.id,
							text: fact.content,
							confidence: fact.confidence,
						})),
				[],
				"messageFacts",
			)
		: Promise.resolve([]);
}

export function readStaticFacts(db: DbClient, organizationId: string) {
	return safeRead(
		() => getTopPlatformFacts(db, { organizationId }, { limit: FACTS_LIMIT }),
		[],
		"facts",
	);
}

export function blendHomeMemoryFacts(
	organizationId: string,
	factRows: Awaited<ReturnType<typeof readStaticFacts>>,
	peopleFactRows: Awaited<ReturnType<typeof readRecentPeopleFacts>>,
	messageFacts: FlatFact[],
): FlatFact[] {
	const staticFacts: FlatFact[] = factRows
		.filter((row) =>
			isMemorySearchFactEligible(row.fact, { orgId: organizationId }),
		)
		.map((row) => ({
			id: row.fact.id,
			text: row.fact.content,
			...(typeof row.fact.confidence === "number"
				? { confidence: row.fact.confidence }
				: {}),
		}));

	// Blend people and message-matched facts ahead of static facts, deduped by id.
	const seenFactIds = new Set<string>();
	const blendedFacts: FlatFact[] = [];
	const peopleFacts: FlatFact[] = peopleFactRows
		.filter((fact) =>
			isMemorySearchFactEligible(fact, { orgId: organizationId }),
		)
		.slice(0, 8)
		.map((fact) => ({
			id: fact.id,
			text: `[${fact.updatedAt ?? fact.createdAt}] ${fact.content}`,
			confidence: fact.confidence,
		}));
	for (const fact of [...peopleFacts, ...messageFacts, ...staticFacts]) {
		if (!seenFactIds.has(fact.id)) {
			seenFactIds.add(fact.id);
			blendedFacts.push(fact);
		}
	}
	return blendedFacts;
}
