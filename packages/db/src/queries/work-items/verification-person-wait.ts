import { alias } from "drizzle-orm/pg-core";
import { jsonRead, unixTime } from "../../core-store/pg-sql";
import { workEvents } from "../../schema-pg/tables/work";
import { workInteractions } from "../../schema-pg/tables/work-interactions";
import {
	and,
	eq,
	gt,
	gte,
	inArray,
	lte,
	min,
	sql,
	type SQLWrapper,
} from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import type { buildVerificationCompletionCohort } from "./verification-completion-cohort";

export function buildVerificationPersonWait(
	db: DbQueryClient,
	focused: ReturnType<typeof buildVerificationCompletionCohort>["focused"],
) {
	const events = workEvents;
	const interactions = workInteractions;
	const closeTime = focused.completedAt;
	const capEnd = (value: SQLWrapper) =>
		unixTime(
			sql`case when ${value} < ${closeTime} then ${value} else ${closeTime} end`,
		);
	const requestEnd = sql`coalesce(${interactions.resolvedAt}, ${interactions.cancelledAt},
		${interactions.expiresAt}, ${interactions.expiredAt}, ${closeTime})`;
	const nextEvent = alias(events, "next_event");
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
				start: sql<number>`${unixTime(interactions.createdAt)}`.as(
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
						start: sql<number>`${unixTime(events.occurredAt)}`.as(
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
							eq(jsonRead(events.payload, ["reviewPolicy"]), "approval"),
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
	return { waitIntervals, waitSweep, personWait };
}
