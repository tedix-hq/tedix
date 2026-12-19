import {
	and,
	count,
	eq,
	exists,
	gt,
	gte,
	inArray,
	isNull,
	lte,
	or,
	sql,
} from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workCaseItems, workCases } from "../../schema/work-cases";
import { workEvents } from "../../schema/work-events";
import { workItemRelations, workItems } from "../../schema/work-items";
import {
	buildVerificationCompletionCohort,
	type VerificationOutcomeItemParams,
	type VerificationOutcomeSummaryParams,
} from "./verification-completion-cohort";
import { buildVerificationPersonWait } from "./verification-person-wait";

export function buildVerificationOutcomeQuery(
	db: DbQueryClient,
	input: VerificationOutcomeSummaryParams | VerificationOutcomeItemParams,
) {
	const items = coreTable(db, workItems);
	const events = coreTable(db, workEvents);
	const relations = coreTable(db, workItemRelations);
	const cases = coreTable(db, workCases);
	const caseLinks = coreTable(db, workCaseItems);
	const { orgId, observedAt } = input;
	const workItemId = "workItemId" in input ? input.workItemId : undefined;
	const { completionEvents, cohort, focused } =
		buildVerificationCompletionCohort(db, input);

	const incidentItem = or(
		eq(items.workKind, "incident"),
		eq(items.workClass, "incident"),
	);
	const followUps = db.$with("follow_ups").as(
		db
			.select({
				sourceId: sql<string>`${focused.id}`.as("follow_up_source_id"),
				relatedId: sql<string>`${items.id}`.as("related_id"),
				kind: sql<string>`'fix'`.as("follow_up_kind"),
			})
			.from(focused)
			// Bind the completion time before looking up fixes in the org's
			// created-at index. D1 can otherwise search the entire organization.
			.crossJoin(items)
			.where(
				and(
					eq(items.orgId, focused.orgId),
					eq(items.reviewOfWorkItemId, focused.id),
					eq(jsonRead(db, items.metadata, ["reviewStep"]), "fix"),
					gte(items.createdAt, focused.firstCompletedAt),
					lte(items.createdAt, observedAt),
				),
			)
			.union(
				db
					.select({
						sourceId: focused.id,
						relatedId: sql<string>`${items.id}`.as("related_id"),
						kind: sql<string>`case when ${incidentItem} then 'incident' else 'fix' end`.as(
							"follow_up_kind",
						),
					})
					.from(focused)
					.innerJoin(
						relations,
						and(
							eq(relations.orgId, focused.orgId),
							or(
								eq(relations.toWorkItemId, focused.id),
								eq(relations.fromWorkItemId, focused.id),
							),
						),
					)
					.innerJoin(
						items,
						and(
							eq(items.orgId, focused.orgId),
							eq(
								items.id,
								sql`case when ${relations.toWorkItemId} = ${focused.id}
					then ${relations.fromWorkItemId} else ${relations.toWorkItemId} end`,
							),
						),
					)
					.where(
						and(
							lte(relations.createdAt, observedAt),
							gte(items.createdAt, focused.firstCompletedAt),
							lte(items.createdAt, observedAt),
							or(
								incidentItem,
								and(
									eq(relations.toWorkItemId, focused.id),
									inArray(jsonRead(db, relations.metadata, ["outcome"]), [
										"fix_forward",
										"revert",
									]),
								),
							),
						),
					),
			)
			.union(
				db
					.select({
						sourceId: focused.id,
						relatedId: sql<string>`${cases.id}`.as("related_id"),
						kind: sql<string>`'incident'`.as("follow_up_kind"),
					})
					.from(focused)
					.innerJoin(
						caseLinks,
						and(
							eq(caseLinks.orgId, focused.orgId),
							eq(caseLinks.workItemId, focused.id),
						),
					)
					// Seek the item's case links before looking up the cases.
					.crossJoin(cases)
					.where(
						and(
							eq(cases.orgId, caseLinks.orgId),
							eq(cases.id, caseLinks.caseId),
							eq(cases.kind, "incident"),
							lte(caseLinks.discoveredAt, observedAt),
							gte(cases.openedAt, focused.firstCompletedAt),
							lte(cases.openedAt, observedAt),
						),
					),
			),
	);
	const checkObservation = and(
		eq(events.orgId, focused.orgId),
		eq(events.workItemId, focused.id),
		eq(events.eventType, "work.check_observed"),
		gte(events.occurredAt, focused.completedAt),
		lte(events.occurredAt, observedAt),
		workItemId
			? or(isNull(focused.sequence), gt(events.sequence, focused.sequence))
			: undefined,
	);
	const observedChecks = db.$with("observed_checks").as(
		db
			.select({
				id: sql<string>`${focused.id}`.as("observation_work_id"),
				checked: sql<number>`count(*)`.as("checked"),
				wouldBlock:
					sql<number>`sum(case when ${jsonRead(db, events.payload, ["wouldBlock"], "boolean")}
				then 1 else 0 end)`.as("would_block"),
			})
			.from(focused)
			.innerJoin(events, checkObservation)
			.where(
				workItemId
					? undefined
					: eq(
							jsonRead(db, events.payload, ["checkWorkItemId"]),
							focused.observedCheckId,
						),
			)
			.groupBy(focused.id),
	);

	const { waitIntervals, waitSweep, personWait } = buildVerificationPersonWait(
		db,
		focused,
	);
	const reopened = exists(
		db
			.select({ one: sql`1` })
			.from(events)
			.where(
				and(
					eq(events.orgId, workItemId ? orgId : focused.orgId),
					eq(events.workItemId, workItemId ?? focused.id),
					inArray(events.eventType, ["work.reopened", "work.accepted"]),
					lte(events.occurredAt, observedAt),
					or(
						gt(events.occurredAt, focused.firstCompletedAt),
						and(
							eq(events.occurredAt, focused.firstCompletedAt),
							gt(events.sequence, focused.firstSequence),
						),
					),
				),
			),
	);
	const followUpCount = (kind: "fix" | "incident") =>
		db
			.select({ total: count() })
			.from(followUps)
			.where(and(eq(followUps.sourceId, focused.id), eq(followUps.kind, kind)));
	return {
		focused,
		personWait,
		observedChecks,
		reopened,
		followUpCount,
		checkObservation,
		query: db.with(
			completionEvents,
			cohort,
			focused,
			followUps,
			observedChecks,
			waitIntervals,
			waitSweep,
			personWait,
		),
	};
}
