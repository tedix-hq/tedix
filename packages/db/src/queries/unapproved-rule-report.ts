/**
 * Learned rules no one has approved, across organizations: the facts whose
 * graph node should carry an archived date (Work a632a09a). Ids and states
 * only, never rule text.
 */
import { and, asc, inArray, like } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { memoryFacts } from "../schema-pg/tables/memory";

export function listUnapprovedRuleRefs(
	db: DbQueryClient,
	input: { limit: number },
) {
	return db
		.select({
			id: memoryFacts.id,
			organizationId: memoryFacts.organizationId,
			visibility: memoryFacts.visibility,
			reviewStatus: memoryFacts.reviewStatus,
		})
		.from(memoryFacts)
		.where(
			and(
				inArray(memoryFacts.reviewStatus, ["pending", "superseded"]),
				like(memoryFacts.topicKey, "learning-feed:%"),
			),
		)
		.orderBy(asc(memoryFacts.organizationId), asc(memoryFacts.id))
		.limit(input.limit);
}
