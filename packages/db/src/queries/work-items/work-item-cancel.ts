import { jsonRead } from "../../core-store/pg-sql";
import {
	workAttempts,
	workItemComments,
	workItemRelations,
	workItems,
} from "../../schema-pg/core";
import type { WorkProposalVerdict } from "@tedix/api-contract/schemas/work-proposal-triage";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { type WorkItem, workItemStoredColumns } from "../../schema/work-items";
import { normalizeWorkItemRow } from "./normalization";
import { settlementVerification } from "./review-verification";
import { retireDecisionReviews } from "./decision-review-retirement";
import { openOwedPublishedChecks } from "./owed-published-checks";
import { coveredCommits } from "./published-without-review";
import { buildRetireDecidedProposalDigestsStatement } from "./proposal-digests";
import {
	getScopedWorkItem,
	selectedStoredColumns,
	type WorkActor,
	WorkFactoryError,
} from "./factory-state";
import {
	lifecycleEventInsert,
	refusedWorkWriteReason,
} from "@tedix/db/queries/work-items/work-item-lifecycle-statements";

export async function cancelWorkItem(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		actor: WorkActor;
		reason?: string;
		expectedWorkItemVersion?: number;
		hygiene?: { humanQuietHours: number; noAttempts: boolean };
		cancelledAt?: string;
		proposalVerdict?: WorkProposalVerdict;
		/**
		 * A triage exit: the item must still be proposed. A duplicate records its
		 * `duplicates` relation in the same batch as the cancellation.
		 */
		triage?:
			| { exit: "declined" }
			| {
					exit: "duplicate";
					relationId: string;
					duplicateOfWorkItemId: string;
			  };
	},
): Promise<WorkItem> {
	const storeWorkAttempts = workAttempts;
	const storeWorkItemComments = workItemComments;
	const storeWorkItemRelations = workItemRelations;
	const storeWorkItems = workItems;
	const cancelledAt = params.cancelledAt ?? new Date().toISOString();
	const prior = await getScopedWorkItem(db, params.orgId, params.workItemId);
	const humanCutoff = params.hygiene
		? new Date(
				Date.parse(cancelledAt) -
					Math.max(48, params.hygiene.humanQuietHours) * 3600000,
			).toISOString()
		: null;
	const cancelMutation = db
		.update(storeWorkItems)
		.set({
			disposition: "cancelled",
			cancelledAt,
			metadata: params.proposalVerdict
				? { ...prior.metadata, proposalDecisionId: params.proposalVerdict.id }
				: undefined,
			updatedAt: cancelledAt,
			version: sql`${storeWorkItems.version} + 1`,
		})
		.where(
			and(
				eq(storeWorkItems.orgId, params.orgId),
				eq(storeWorkItems.id, params.workItemId),
				eq(
					storeWorkItems.version,
					params.expectedWorkItemVersion ?? prior.version,
				),
				params.triage
					? eq(storeWorkItems.disposition, "proposed")
					: inArray(storeWorkItems.disposition, ["proposed", "accepted"]),
				params.proposalVerdict && params.triage?.exit === "duplicate"
					? sql`EXISTS (SELECT 1 FROM ${storeWorkItems} original WHERE original.org_id = ${params.orgId} AND original.id = ${params.triage.duplicateOfWorkItemId} AND original.project_id = ${prior.projectId} AND original.disposition IN ('accepted','completed'))`
					: undefined,
				sql`NOT EXISTS (SELECT 1 FROM ${storeWorkAttempts} active_attempt WHERE active_attempt.org_id = ${params.orgId} AND active_attempt.work_item_id = ${params.workItemId} AND active_attempt.runtime_state IN ('queued','running','waiting','retrying') AND (active_attempt.expires_at IS NULL OR active_attempt.expires_at > ${cancelledAt}))`,
				params.hygiene
					? sql`NOT EXISTS (SELECT 1 FROM ${storeWorkItemComments} human_comment WHERE human_comment.org_id = ${params.orgId} AND human_comment.work_item_id = ${params.workItemId} AND human_comment.author_type = 'user' AND (${sql`CASE WHEN pg_input_is_valid(human_comment.created_at, 'timestamp with time zone') THEN (CASE WHEN human_comment.created_at ~ '(Z|[+-][0-9]{2}:[0-9]{2})$' THEN human_comment.created_at::timestamptz ELSE human_comment.created_at::timestamp AT TIME ZONE 'UTC' END) >= ${humanCutoff}::timestamptz ELSE true END`}))`
					: undefined,
				params.hygiene?.noAttempts
					? sql`NOT EXISTS (SELECT 1 FROM ${storeWorkAttempts} prior_attempt WHERE prior_attempt.org_id = ${params.orgId} AND prior_attempt.work_item_id = ${params.workItemId})`
					: undefined,
			),
		)
		.returning(selectedStoredColumns(workItems, workItemStoredColumns));
	const cancelEvent = lifecycleEventInsert(db, {
		orgId: params.orgId,
		workItemId: params.workItemId,
		disposition: "cancelled",
		expectedVersion: prior.version + 1,
		eventType: "work.cancelled",
		proposalDecisionId: params.proposalVerdict?.id,
		actor: params.actor,
		occurredAt: cancelledAt,
		payload: {
			projectId: prior.projectId,
			reviewPolicy: prior.reviewPolicy,
			...settlementVerification(undefined),
			reason: params.reason ?? null,
			...(params.proposalVerdict
				? { proposalVerdict: params.proposalVerdict }
				: {}),
			...(params.triage ? { triageExit: params.triage.exit } : {}),
			...(params.triage?.exit === "duplicate"
				? { duplicateOfWorkItemId: params.triage.duplicateOfWorkItemId }
				: {}),
		},
	});
	const duplicate =
		params.triage?.exit === "duplicate" ? params.triage : undefined;
	const [cancelledRows] = await db.batch([
		cancelMutation,
		cancelEvent,
		buildRetireDecidedProposalDigestsStatement(db, {
			orgId: params.orgId,
			workItemId: params.workItemId,
			priorVerdictId: prior.metadata?.proposalDecisionId,
			now: cancelledAt,
		}),
		...(duplicate
			? [
					db
						.insert(storeWorkItemRelations)
						.select(
							db
								.select({
									id: sql<string>`${duplicate.relationId}`.as("id"),
									orgId: storeWorkItems.orgId,
									fromWorkItemId: sql<string>`${storeWorkItems.id}`.as(
										"from_work_item_id",
									),
									toWorkItemId:
										sql<string>`${duplicate.duplicateOfWorkItemId}`.as(
											"to_work_item_id",
										),
									relationType: sql<"duplicates">`'duplicates'`.as(
										"relation_type",
									),
									metadata: sql<Record<string, JsonValue>>`'{}'`.as("metadata"),
									createdAt: sql<string>`${cancelledAt}`.as("created_at"),
								})
								.from(storeWorkItems)
								.where(
									and(
										eq(storeWorkItems.orgId, params.orgId),
										eq(storeWorkItems.id, params.workItemId),
										eq(storeWorkItems.version, prior.version + 1),
										eq(storeWorkItems.disposition, "cancelled"),
										params.proposalVerdict
											? sql`${jsonRead(storeWorkItems.metadata, ["proposalDecisionId"])} = ${params.proposalVerdict.id}`
											: undefined,
									),
								),
						)
						.onConflictDoNothing(),
				]
			: []),
	]);
	const item = cancelledRows[0];
	if (!item)
		throw new WorkFactoryError(
			"NOT_READY",
			params.triage
				? "Only proposed work can leave triage this way"
				: await refusedWorkWriteReason(db, {
						orgId: params.orgId,
						workItemId: params.workItemId,
						expectedVersion: params.expectedWorkItemVersion ?? prior.version,
						at: cancelledAt,
						terminal: "Terminal work cannot be cancelled",
						action: "cancelled",
					}),
		);
	await retireDecisionReviews(db, {
		orgId: params.orgId,
		workItemId: item.id,
		now: cancelledAt,
	});
	// A Check of a published change is owed until it has a verdict.
	if (prior.reviewOfWorkItemId && coveredCommits(prior).length)
		await openOwedPublishedChecks(db, {
			orgId: params.orgId,
			at: cancelledAt,
			workItemId: prior.reviewOfWorkItemId,
		});
	return normalizeWorkItemRow(item);
}
