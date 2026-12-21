import { sql, type SQL } from "drizzle-orm";
import type { RunnerChecks } from "@tedix/api-contract/schemas/runner-policy";
import { coreTable } from "../../core-store/client";
import { jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	type WorkItem,
	workItems as d1WorkItems,
} from "../../schema/work-items";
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
	},
) {
	const { item, parent, checks, at, winner, failure } = params;
	const items = coreTable(db, d1WorkItems);
	return createReviewStep(db, parent, {
		checks,
		id: crypto.randomUUID(),
		step: "fix",
		at,
		detachedFromCheck: item.id,
		after: sql`${winner}
				AND (${items.disposition} = 'accepted' OR ${jsonRead(db, items.metadata, ["reviewCompletionId"])} IS NULL)
				AND (${items.disposition} <> 'accepted' OR ${items.reviewWorkItemId} IS NULL OR ${items.reviewWorkItemId} <> ${item.id})`,
		failure,
	});
}
