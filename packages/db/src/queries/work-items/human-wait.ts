import { sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { workItems as d1WorkItems } from "../../schema/work-items";
import { workInteractions as d1WorkInteractions } from "../../schema/work-factory";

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
			AND NOT (
				${workItems.reviewOfWorkItemId} IS NOT NULL
				AND COALESCE(human_request.source, '') = 'deadline-decisions'
			)
			AND (human_request.expires_at IS NULL OR human_request.expires_at > ${now})
	)`}`;
}

export const HUMAN_WAIT_DETAIL =
	"Waiting on a person's answer to an open request";
