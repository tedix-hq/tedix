import {
	and,
	count,
	desc,
	eq,
	exists,
	gt,
	gte,
	inArray,
	isNotNull,
	isNull,
	lt,
	lte,
	min,
	or,
	sql,
	type SQLWrapper,
} from "drizzle-orm";
import { alias as pgAlias } from "drizzle-orm/pg-core";
import { alias as sqliteAlias } from "drizzle-orm/sqlite-core";
import type {
	WorkItemReviewPolicy,
	WorkVerificationMethod,
} from "@tedix/api-contract/schemas/work-item-verification";
import { coreTable } from "../../core-store/client";
import {
	coreStore,
	jsonRead,
	jsonType,
	unixTime,
} from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workCaseItems, workCases } from "../../schema/work-cases";
import { workInteractions } from "../../schema/work-interactions";
import { workEvents } from "../../schema/work-events";
import { workItemRelations, workItems } from "../../schema/work-items";

type OutcomeRow = {
	projectId: string | null;
	reviewPolicy: WorkItemReviewPolicy;
	verificationMethod: WorkVerificationMethod | "unrecorded";
	completed: number;
	reopened: number;
	fixes: number;
	incidents: number;
	observedChecks: number;
	observedChecksWithIncident: number;
	wouldBlock: number;
	wouldBlockWithIncident: number;
	itemsWaitingOnPerson: number;
	personWaitSeconds: number;
};

type CompletionWindow = { since: string; until: string; projectId?: string };
type VerificationScope = { orgId: string; observedAt: string };

function verificationOutcomesQuery(
	db: DbQueryClient,
	input: VerificationScope & (CompletionWindow | { workItemId: string }),
) {
	const items = coreTable(db, workItems);
	const events = coreTable(db, workEvents);
	const relations = coreTable(db, workItemRelations);
	const interactions = coreTable(db, workInteractions);
	const cases = coreTable(db, workCases);
	const caseLinks = coreTable(db, workCaseItems);
	const { orgId, observedAt } = input;
	const window = "since" in input ? input : undefined;
	const workItemId = "workItemId" in input ? input.workItemId : undefined;
	const inWindow = (
		column: typeof events.occurredAt | typeof items.completedAt,
	) =>
		window
			? and(gte(column, window.since), lt(column, window.until))
			: lte(column, observedAt);
	const completionEvents = db.$with("completion_events").as(
		db
			.select({
				workItemId: events.workItemId,
				orgId: events.orgId,
				sequence: events.sequence,
				occurredAt: events.occurredAt,
				payload: events.payload,
				position: sql<number>`row_number() over (
				partition by ${events.workItemId} order by ${events.sequence} desc
			)`.as("completion_position"),
				firstSequence: sql<number>`min(${events.sequence}) over (
				partition by ${events.workItemId}
			)`.as("first_completion_sequence"),
				firstOccurredAt: sql<string>`min(${events.occurredAt}) over (
				partition by ${events.workItemId}
			)`.as("first_completion_at"),
			})
			.from(events)
			.where(
				and(
					eq(events.orgId, orgId),
					eq(events.eventType, "work.completed"),
					inWindow(events.occurredAt),
					workItemId ? eq(events.workItemId, workItemId) : undefined,
				),
			),
	);
	const { payload } = completionEvents;
	const cohort = db.$with("cohort").as(
		db
			.select({
				id: sql<string>`${items.id}`.as("cohort_id"),
				orgId: sql<string>`${items.orgId}`.as("cohort_org_id"),
				sequence: sql<number | null>`${completionEvents.sequence}`.as(
					"completion_sequence",
				),
				observedCheckId: sql<
					string | null
				>`${jsonRead(db, payload, ["reviewWorkItemId"])}`.as(
					"observed_check_id",
				),
				completionCheckId: sql<
					string | null
				>`${jsonRead(db, payload, ["verification", "reviewWorkItemId"])}`.as(
					"completion_check_id",
				),
				completedAt:
					sql<string>`coalesce(${completionEvents.occurredAt}, ${items.completedAt})`.as(
						"cohort_completed_at",
					),
				// A reopen or follow-up after an earlier completion in the window
				// still counts when the item was completed again.
				firstSequence: sql<number | null>`${completionEvents.firstSequence}`.as(
					"cohort_first_sequence",
				),
				firstCompletedAt:
					sql<string>`coalesce(${completionEvents.firstOccurredAt}, ${items.completedAt})`.as(
						"cohort_first_completed_at",
					),
				projectId: sql<
					string | null
				>`case when ${jsonType(db, payload, ["projectId"])} is not null
				then ${jsonRead(db, payload, ["projectId"])} else ${items.projectId} end`.as(
					"cohort_project_id",
				),
				reviewPolicy:
					sql<WorkItemReviewPolicy>`coalesce(${jsonRead(db, payload, ["reviewPolicy"])}, ${items.reviewPolicy})`.as(
						"cohort_review_policy",
					),
				verificationMethod: sql<
					OutcomeRow["verificationMethod"]
				>`coalesce(${jsonRead(db, payload, ["verification", "method"])}, 'unrecorded')`.as(
					"verification_method",
				),
			})
			.from(items)
			.leftJoin(
				completionEvents,
				and(
					eq(completionEvents.orgId, items.orgId),
					eq(completionEvents.workItemId, items.id),
					eq(completionEvents.position, 1),
				),
			)
			.where(
				and(
					eq(items.orgId, orgId),
					workItemId ? eq(items.id, workItemId) : undefined,
					or(isNotNull(completionEvents.sequence), inWindow(items.completedAt)),
				),
			),
	);
	const focused = db.$with("focused").as(
		db
			.select()
			.from(cohort)
			.where(
				window?.projectId === undefined
					? undefined
					: eq(cohort.projectId, window.projectId),
			),
	);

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

	const closeTime = focused.completedAt;
	const capEnd = (value: SQLWrapper) =>
		unixTime(
			db,
			sql`case when ${value} < ${closeTime} then ${value} else ${closeTime} end`,
		);
	const requestEnd = sql`coalesce(${interactions.resolvedAt}, ${interactions.cancelledAt},
		${interactions.expiresAt}, ${interactions.expiredAt}, ${closeTime})`;
	const nextEvent =
		coreStore(db) === "postgres"
			? (pgAlias as unknown as typeof sqliteAlias)(events, "next_event")
			: sqliteAlias(events, "next_event");
	const nextReviewEvent = db
		.select({ at: min(nextEvent.occurredAt) })
		.from(nextEvent)
		.where(
			and(
				eq(nextEvent.orgId, focused.orgId),
				eq(nextEvent.workItemId, focused.id),
				gt(nextEvent.sequence, events.sequence),
				inArray(nextEvent.eventType, [
					"work.review_policy_changed",
					"work.completed",
					"work.cancelled",
					"work.reopened",
				]),
			),
		);
	const waitIntervals = db.$with("wait_intervals").as(
		db
			.select({
				id: sql<string>`${focused.id}`.as("wait_work_id"),
				start: sql<number>`${unixTime(db, interactions.createdAt)}`.as(
					"start_second",
				),
				end: sql<number>`${capEnd(requestEnd)}`.as("end_second"),
			})
			.from(focused)
			.innerJoin(
				interactions,
				and(
					eq(interactions.orgId, focused.orgId),
					eq(interactions.workItemId, focused.id),
				),
			)
			.where(
				and(
					eq(interactions.targetType, "user"),
					inArray(interactions.kind, ["question", "input", "handoff"]),
					lte(interactions.createdAt, closeTime),
				),
			)
			.unionAll(
				db
					.select({
						id: focused.id,
						start: sql<number>`${unixTime(db, events.occurredAt)}`.as(
							"start_second",
						),
						end: sql<number>`${capEnd(sql`coalesce(${nextReviewEvent}, ${closeTime})`)}`.as(
							"end_second",
						),
					})
					.from(focused)
					.innerJoin(
						events,
						and(
							eq(events.orgId, focused.orgId),
							eq(events.workItemId, focused.id),
						),
					)
					.where(
						and(
							inArray(events.eventType, [
								"work.handed_in",
								"work.review_policy_changed",
							]),
							lte(events.occurredAt, closeTime),
							eq(jsonRead(db, events.payload, ["reviewPolicy"]), "approval"),
						),
					),
			),
	);
	const waitSweep = db.$with("wait_sweep").as(
		db
			.select({
				id: waitIntervals.id,
				start: waitIntervals.start,
				end: waitIntervals.end,
				priorEnd: sql<number | null>`max(${waitIntervals.end}) over (
				partition by ${waitIntervals.id} order by ${waitIntervals.start}, ${waitIntervals.end}
				rows between unbounded preceding and 1 preceding
			)`.as("prior_end"),
			})
			.from(waitIntervals)
			.where(gte(waitIntervals.end, waitIntervals.start)),
	);
	const personWait = db.$with("person_wait").as(
		db
			.select({
				id: waitSweep.id,
				seconds: sql<number>`sum(case
				when ${waitSweep.priorEnd} is null or ${waitSweep.priorEnd} <= ${waitSweep.start}
					then ${waitSweep.end} - ${waitSweep.start}
				when ${waitSweep.priorEnd} < ${waitSweep.end}
					then ${waitSweep.end} - ${waitSweep.priorEnd}
				else 0 end)`.as("wait_seconds"),
			})
			.from(waitSweep)
			.groupBy(waitSweep.id),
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

/** Latest completion per item in the cohort. Follow-ups are counted through observedAt. */
export async function summarizeWorkVerificationOutcomes(
	db: DbQueryClient,
	input: VerificationScope & CompletionWindow,
): Promise<OutcomeRow[]> {
	const {
		focused,
		personWait,
		observedChecks,
		reopened,
		followUpCount,
		query,
	} = verificationOutcomesQuery(db, input);
	const incidents = followUpCount("incident");
	const summed = (value: SQLWrapper) =>
		sql<number>`coalesce(sum(${value}), 0)`.mapWith(Number);
	return query
		.select({
			projectId: focused.projectId,
			reviewPolicy: focused.reviewPolicy,
			verificationMethod: focused.verificationMethod,
			completed: count().as("completed"),
			reopened: summed(sql`case when ${reopened} then 1 else 0 end`).as(
				"reopened",
			),
			fixes: summed(followUpCount("fix")).as("fixes"),
			incidents: summed(incidents).as("incidents"),
			observedChecks: summed(observedChecks.checked).as(
				"observed_checks_total",
			),
			observedChecksWithIncident: summed(
				sql`case when ${incidents} > 0 then ${observedChecks.checked} end`,
			).as("observed_checks_with_incident"),
			wouldBlock: summed(observedChecks.wouldBlock).as("would_block_total"),
			wouldBlockWithIncident: summed(
				sql`case when ${incidents} > 0 then ${observedChecks.wouldBlock} end`,
			).as("would_block_with_incident"),
			itemsWaitingOnPerson: count(personWait.id).as("items_waiting_on_person"),
			personWaitSeconds: summed(personWait.seconds).as("person_wait_seconds"),
		})
		.from(focused)
		.leftJoin(personWait, eq(personWait.id, focused.id))
		.leftJoin(observedChecks, eq(observedChecks.id, focused.id))
		.groupBy(
			focused.projectId,
			focused.reviewPolicy,
			focused.verificationMethod,
		)
		.orderBy(
			focused.projectId,
			focused.reviewPolicy,
			focused.verificationMethod,
		);
}

/** Latest delivery for this item, with later outcomes through observedAt. */
export async function readWorkVerificationOutcomes(
	db: DbQueryClient,
	input: VerificationScope & { workItemId: string },
) {
	const {
		focused,
		personWait,
		observedChecks,
		reopened,
		followUpCount,
		checkObservation,
		query,
	} = verificationOutcomesQuery(db, input);
	const events = coreTable(db, workEvents);
	const items = coreTable(db, workItems);
	const observedVerdict = db
		.select({ verdict: jsonRead(db, events.payload, ["verdict"]) })
		.from(events)
		.where(checkObservation)
		.orderBy(desc(events.sequence))
		.limit(1);
	const completionVerdict = db
		.select({
			verdict: jsonRead(db, items.metadata, ["reviewVerdict", "verdict"]),
		})
		.from(items)
		.where(
			and(
				eq(items.orgId, focused.orgId),
				eq(items.id, focused.completionCheckId),
				eq(items.reviewOfWorkItemId, focused.id),
			),
		);
	const [row] = await query
		.select({
			completedAt: focused.completedAt,
			reviewPolicy: focused.reviewPolicy,
			verificationMethod: focused.verificationMethod,
			checkVerdict: sql<
				string | null
			>`coalesce((${observedVerdict}), (${completionVerdict}))`.as(
				"check_verdict",
			),
			reopened: sql<number>`case when ${reopened} then 1 else 0 end`
				.mapWith(Boolean)
				.as("reopened"),
			fixes: sql<number>`(${followUpCount("fix")})`.mapWith(Number).as("fixes"),
			incidents: sql<number>`(${followUpCount("incident")})`
				.mapWith(Number)
				.as("incidents"),
			observedChecks: sql<number>`coalesce(${observedChecks.checked}, 0)`
				.mapWith(Number)
				.as("observed_checks_total"),
			personWaitSeconds: sql<number>`coalesce(${personWait.seconds}, 0)`
				.mapWith(Number)
				.as("person_wait_seconds"),
		})
		.from(focused)
		.leftJoin(personWait, eq(personWait.id, focused.id))
		.leftJoin(observedChecks, eq(observedChecks.id, focused.id));
	return row ?? null;
}
