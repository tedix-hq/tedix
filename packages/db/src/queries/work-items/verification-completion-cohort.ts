import { and, eq, gte, isNotNull, lt, lte, or, sql } from "drizzle-orm";
import type {
	WorkItemReviewPolicy,
	WorkVerificationMethod,
} from "@tedix/api-contract/schemas/work-item-verification";
import { coreTable } from "../../core-store/client";
import { jsonRead, jsonType } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workEvents } from "../../schema/work-events";
import { workItems } from "../../schema/work-items";

type VerificationScope = { orgId: string; observedAt: string };

export type VerificationOutcomeSummaryParams = VerificationScope & {
	since: string;
	until: string;
	projectId?: string;
};

export type VerificationOutcomeItemParams = VerificationScope & {
	workItemId: string;
};

export function buildVerificationCompletionCohort(
	db: DbQueryClient,
	input: VerificationOutcomeSummaryParams | VerificationOutcomeItemParams,
) {
	const items = coreTable(db, workItems);
	const events = coreTable(db, workEvents);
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
					WorkVerificationMethod | "unrecorded"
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
	return { completionEvents, cohort, focused };
}
