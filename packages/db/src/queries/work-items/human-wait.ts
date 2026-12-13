import {
	and,
	eq,
	exists,
	gt,
	inArray,
	isNull,
	ne,
	not,
	or,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { LANE_FAILURE_DECISION_SOURCE } from "./lane-attempt-grants";
import { jsonRead } from "../../core-store/dialect";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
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
export function workHasUnresolvedHumanInteraction(
	db: DbQueryClient,
	now: string,
) {
	const workItems = coreTable(db, d1WorkItems);
	const request = alias(coreTable(db, d1WorkInteractions), "human_request");
	const source = sql`coalesce(${request.source}, '')`;
	return sql<boolean>`${exists(
		db
			.select({ one: sql`1` })
			.from(request)
			.where(
				and(
					eq(request.orgId, workItems.orgId),
					eq(request.workItemId, workItems.id),
					eq(request.targetType, "user").inlineParams(),
					inArray(request.kind, [
						"question",
						"input",
						"handoff",
					]).inlineParams(),
					eq(request.status, "open").inlineParams(),
					// The Attempt limit already gates this Work version.
					not(
						and(
							eq(source, LANE_FAILURE_DECISION_SOURCE),
							eq(request.creatorType, "system"),
						)!,
					).inlineParams(),
					or(
						ne(source, "work-run-block").inlineParams(),
						and(
							eq(
								request.id,
								jsonRead(db, workItems.metadata, ["runBlock", "interactionId"]),
							),
							eq(
								jsonRead(db, workItems.metadata, ["runBlock", "kind"]),
								sql`'person'`,
							),
							eq(
								jsonRead(
									db,
									workItems.metadata,
									["runBlock", "version"],
									"number",
								),
								workItems.version,
							),
						),
					),
					not(
						and(
							isReviewWork(db),
							eq(source, "deadline-decisions").inlineParams(),
						)!,
					),
					or(isNull(request.expiresAt), gt(request.expiresAt, now)),
				),
			),
	)}`;
}

export const HUMAN_WAIT_DETAIL =
	"Waiting on a person's answer to an open request";
