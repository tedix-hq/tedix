import { count, eq, sql, type SQLWrapper } from "drizzle-orm";
import type {
	WorkItemReviewPolicy,
	WorkVerificationMethod,
} from "@tedix/api-contract/schemas/work-item-verification";
import type { DbQueryClient } from "../../query-client";
import type { VerificationOutcomeSummaryParams } from "./verification-completion-cohort";
import { buildVerificationOutcomeQuery } from "./verification-outcome-query";

type VerificationOutcomeSummaryResult = {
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

/** Latest completion per item in the cohort. Follow-ups are counted through observedAt. */
export async function summarizeWorkVerificationOutcomes(
	db: DbQueryClient,
	input: VerificationOutcomeSummaryParams,
): Promise<VerificationOutcomeSummaryResult[]> {
	const {
		focused,
		personWait,
		observedChecks,
		reopened,
		followUpCount,
		query,
	} = buildVerificationOutcomeQuery(db, input);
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
