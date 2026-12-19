import { and, desc, eq, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workEvents } from "../../schema/work-events";
import { workItems } from "../../schema/work-items";
import type { VerificationOutcomeItemParams } from "./verification-completion-cohort";
import { buildVerificationOutcomeQuery } from "./verification-outcome-query";

/** Latest delivery for this item, with later outcomes through observedAt. */
export async function readWorkVerificationOutcomes(
	db: DbQueryClient,
	input: VerificationOutcomeItemParams,
) {
	const {
		focused,
		personWait,
		observedChecks,
		reopened,
		followUpCount,
		checkObservation,
		query,
	} = buildVerificationOutcomeQuery(db, input);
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
