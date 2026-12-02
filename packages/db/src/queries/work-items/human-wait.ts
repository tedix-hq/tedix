import { sql } from "drizzle-orm";
import { jsonRead } from "../../core-store/dialect";
import { coreTable } from "../../core-store/client";
import { workItems as d1WorkItems } from "../../schema/work-items";
import { workInteractions as d1WorkInteractions } from "../../schema/work-factory";

export function isReviewWork(db: object) {
	const workItems = coreTable(db, d1WorkItems);
	return sql<boolean>`(
		${workItems.reviewOfWorkItemId} IS NOT NULL
		OR COALESCE(${jsonRead(db, workItems.metadata, ["reviewStep"])}, '') IN ('check', 'fix')
	)`;
}

/** Canonical requests hold every executor, independently of local run receipts. */
export function workHasUnresolvedHumanInteraction(db: object, now: string) {
	const workItems = coreTable(db, d1WorkItems);
	const interactions = coreTable(db, d1WorkInteractions);
	return sql<boolean>`${sql`EXISTS (
		SELECT 1 FROM ${interactions} human_request
		WHERE human_request.org_id = ${workItems.orgId}
			AND human_request.work_item_id = ${workItems.id}
			AND human_request.target_type = 'user'
			AND human_request.kind IN ('question', 'input', 'handoff')
			AND human_request.status = 'open'
			AND (coalesce(human_request.source, '') <> 'work-run-block' OR (
				human_request.id = ${jsonRead(db, workItems.metadata, ["runBlock", "interactionId"])}
				AND ${jsonRead(db, workItems.metadata, ["runBlock", "kind"])} = 'person'
				AND ${jsonRead(db, workItems.metadata, ["runBlock", "version"], "number")} = ${workItems.version}
			))
			AND NOT (
				${isReviewWork(db)}
				AND COALESCE(human_request.source, '') = 'deadline-decisions'
			)
			AND (human_request.expires_at IS NULL OR human_request.expires_at > ${now})
	)`}`;
}

export const HUMAN_WAIT_DETAIL =
	"Waiting on a person's answer to an open request";
