import { jsonRead } from "../../core-store/pg-sql";
import { workItems } from "../../schema-pg/tables/work";
import { sql, type SQL } from "drizzle-orm";
import type { RunnerChecks } from "@tedix/api-contract/schemas/runner-policy";
import type { DbQueryClient } from "../../query-client";
import { type WorkItem } from "../../schema/work-items";
import { coveredCommits } from "./published-without-review";
import { createReviewStep } from "./review-steps";

export function buildDetachedReviewFixStepStatement(
	db: DbQueryClient,
	params: {
		item: WorkItem;
		parent: WorkItem;
		checks: RunnerChecks;
		at: string;
		winner: SQL;
		failure?: string;
		urgent?: boolean;
		/** Its fault is live even when someone closed the original without it. */
		publishedCheck: boolean;
	},
) {
	const { item, parent, checks, at, winner, failure } = params;
	const items = workItems;
	const open = params.publishedCheck
		? undefined
		: sql`AND (${items.disposition} = 'accepted' OR ${jsonRead(items.metadata, ["reviewCompletionId"])} IS NULL)`;
	return createReviewStep(db, parent, {
		checks,
		id: crypto.randomUUID(),
		step: "fix",
		at,
		sourceCheck: item.id,
		answers: coveredCommits(item),
		// Open Work closes only after this Fix too, so the Fix stays its step.
		detached: !(params.publishedCheck && parent.disposition === "accepted"),
		after: sql`${winner}
				${open}
				AND (${items.disposition} <> 'accepted' OR ${items.reviewWorkItemId} IS NULL OR ${items.reviewWorkItemId} <> ${item.id})`,
		failure,
		urgent: params.urgent,
	});
}
