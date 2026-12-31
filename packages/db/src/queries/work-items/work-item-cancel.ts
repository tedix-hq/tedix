import { announceApprovalChange } from "../../core-store/work-change";
import { creatorWithdrawalGuard } from "./creator-withdrawal";
import { reopenedPins } from "./reopened-plan";
import { REOPENED_HOLD_REASON } from "@tedix/api-contract/schemas/work-execution";
import { jsonRead } from "../../core-store/pg-sql";
import {
	workAttempts,
	workItemComments,
	workItemRelations,
	workItems,
} from "../../schema-pg/tables/work";
import type { WorkProposalVerdict } from "@tedix/api-contract/schemas/work-proposal-triage";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, inArray, isNotNull, not, sql } from "drizzle-orm";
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

/**
 * Back to Accepted, held. A person's task needs no more. A tedi's or agent's
 * task also gets a reason only a person can lift, so no sweep or runner starts
 * it; the runner pins stay and the earlier hold reason and note go.
 */
export async function reopenTask(
	db: DbQueryClient,
	item: WorkItem,
	userId: string,
	expectedVersion: number,
) {
	const at = new Date().toISOString();
	const revision = crypto.randomUUID();
	const metadata =
		item.executorType === "human"
			? undefined
			: {
					...item.metadata,
					laneDispatch: {
						...reopenedPins(item.metadata?.laneDispatch),
						reason: REOPENED_HOLD_REASON,
					},
				};
	const [rows] = await db.batch([
		db
			.update(workItems)
			.set({
				metadata,
				disposition: "accepted",
				cancelledAt: null,
				dispatchState: "held",
				admissionSpecRevision: revision,
				updatedAt: at,
				version: expectedVersion + 1,
			})
			.where(
				and(
					eq(workItems.orgId, item.orgId),
					eq(workItems.id, item.id),
					eq(workItems.version, expectedVersion),
					eq(workItems.disposition, "cancelled"),
					inArray(workItems.executorType, ["human", "tedi", "external_agent"]),
					isNotNull(workItems.acceptedAt),
				),
			)
			.returning(selectedStoredColumns(workItems, workItemStoredColumns)),
		lifecycleEventInsert(db, {
			orgId: item.orgId,
			workItemId: item.id,
			disposition: "accepted",
			expectedVersion: expectedVersion + 1,
			eventType: "work.reopened",
			actor: { type: "user", id: userId },
			occurredAt: at,
			after: eq(workItems.admissionSpecRevision, revision),
			payload: { projectId: item.projectId },
		}),
	]);
	if (!rows[0])
		throw new WorkFactoryError(
			"NOT_READY",
			"Only a previously accepted, cancelled task with someone to do it, at the expected version, can be reopened.",
		);
	return normalizeWorkItemRow(rows[0]);
}

export async function cancelWorkItem(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		actor: WorkActor;
		reason?: string;
		expectedWorkItemVersion?: number;
		/** Only the verified creators narrow withdrawal path sets this. */
		creatorWithdrawal?: boolean;
		/** Undoing an import: the tasks' owners get no message for each. */
		imported?: boolean;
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
	if (
		params.creatorWithdrawal &&
		(!params.reason?.trim() ||
			!["user", "tedi", "external_agent"].includes(params.actor.type))
	)
		throw new WorkFactoryError(
			"INVALID_INPUT",
			"Withdrawing your proposal requires a verified person or agent and a reason",
		);
	const withdrawalGuard = params.creatorWithdrawal
		? creatorWithdrawalGuard(params.orgId, params.workItemId, params.actor)
		: undefined;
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
				withdrawalGuard,
				params.triage || params.creatorWithdrawal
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
	// Existing cancellation rights remain independent of withdrawal eligibility.
	// Evaluate the mark inside the same batch, after the guarded UPDATE.
	const markGuard =
		prior.disposition === "proposed" &&
		params.reason?.trim() &&
		(params.creatorWithdrawal ||
			["tedi", "external_agent"].includes(params.actor.type))
			? creatorWithdrawalGuard(
					params.orgId,
					params.workItemId,
					params.actor,
					"cancelled",
				)
			: undefined;
	const eventId = crypto.randomUUID();
	const cancelEvent = (withdrawnByCreator: boolean) =>
		lifecycleEventInsert(db, {
			orgId: params.orgId,
			workItemId: params.workItemId,
			disposition: "cancelled",
			expectedVersion: prior.version + 1,
			eventId,
			eventType: "work.cancelled",
			proposalDecisionId: params.proposalVerdict?.id,
			actor: params.actor,
			occurredAt: cancelledAt,
			after: and(
				eq(storeWorkItems.cancelledAt, cancelledAt),
				markGuard
					? withdrawnByCreator
						? markGuard
						: not(markGuard)
					: undefined,
			),
			payload: {
				projectId: prior.projectId,
				reviewPolicy: prior.reviewPolicy,
				...settlementVerification(undefined),
				...(params.imported ? { imported: true } : {}),
				...(withdrawnByCreator ? { withdrawnByCreator: true } : {}),
				reason: withdrawnByCreator
					? params.reason!.trim()
					: (params.reason ?? null),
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
		...(markGuard ? [cancelEvent(true)] : []),
		cancelEvent(false),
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
			params.creatorWithdrawal
				? "Withdrawal refused: the proposal must have a work.created event for this actor, never have been accepted or run, have no other person or agent comment and no accepted Work depending on it; read its current version"
				: params.triage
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
	// Work that still needs a verdict gets another Check.
	if (
		prior.reviewOfWorkItemId &&
		(coveredCommits(prior).length ||
			prior.metadata?.reviewStep === "check" ||
			prior.metadata?.reviewStep === "fix")
	)
		await openOwedPublishedChecks(db, {
			orgId: params.orgId,
			at: cancelledAt,
			workItemId: prior.reviewOfWorkItemId,
		});
	// The database withdraws the open approval requests of an ended task.
	announceApprovalChange(params.orgId);
	return normalizeWorkItemRow(item);
}
