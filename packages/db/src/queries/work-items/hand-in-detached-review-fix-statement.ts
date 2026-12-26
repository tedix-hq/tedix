import { jsonRead } from "../../core-store/pg-sql";
import { workItems } from "../../schema-pg/core";
import { sql, type SQL } from "drizzle-orm";
import type { RunnerChecks } from "@tedix/api-contract/schemas/runner-policy";
import type { DbQueryClient } from "../../query-client";
import { type WorkItem } from "../../schema/work-items";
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
	},
) {
	const { item, parent, checks, at, winner, failure } = params;
	const items = workItems;
	return createReviewStep(db, parent, {
		checks,
		id: crypto.randomUUID(),
		step: "fix",
		at,
		detachedFromCheck: item.id,
		after: sql`${winner}
				AND (${items.disposition} = 'accepted' OR ${jsonRead(items.metadata, ["reviewCompletionId"])} IS NULL)
				AND (${items.disposition} <> 'accepted' OR ${items.reviewWorkItemId} IS NULL OR ${items.reviewWorkItemId} <> ${item.id})`,
		failure,
		urgent: params.urgent,
	});
}
