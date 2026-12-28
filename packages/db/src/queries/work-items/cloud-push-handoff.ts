import {
	CloudPushHandoffSchema,
	RUNNER_ONLY_REPOSITORY,
	type CloudPushHandoff,
} from "@tedix/api-contract/utils/cloud-push";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { jsonRead, jsonWrite } from "../../core-store/pg-sql";
import { workItemComments, workItems } from "../../schema-pg/tables/work";
import type { WorkAttempt } from "../../schema/work-attempts";
import type { WorkItem } from "../../schema/work-items";
import { getWorkAttemptRepositoryAdmission } from "./attempt-repository";
import {
	WORK_ASSIGNED_EVENT_TYPE,
	lifecycleEventInsert,
	workAssignmentPayload,
} from "./work-item-lifecycle-statements";

/**
 * Work a person accepted for a local runner stays assigned to that runner
 * while Home lets a tedi try it first, so it needs no new assignment.
 */
function runnerQueued(item: WorkItem): boolean {
	return item.executorType === "external_agent" && Boolean(item.executorId);
}

/** The id `tedi` leaves the choice of tedi open, so any tedi's Attempt holds it. */
function heldByTedi(item: WorkItem, attempt: WorkAttempt): boolean {
	return (
		item.executorType === "tedi" &&
		(item.executorId === "tedi" || item.executorId === attempt.executorId)
	);
}

/** Commit comments a cloud computer saved when this Attempt's push was refused. */
function savedPush(attempt: WorkAttempt) {
	const comments = workItemComments;
	return and(
		eq(comments.orgId, attempt.orgId),
		eq(comments.workItemId, attempt.workItemId),
		eq(comments.authorType, "tedi"),
		eq(comments.authorId, attempt.executorId),
		eq(jsonRead(comments.metadata, ["source"]), "refused-cloud-push"),
		eq(jsonRead(comments.metadata, ["cloudHandoff", "attemptId"]), attempt.id),
	);
}

/** True when the Attempt left a commit that only a runner can put on main. */
export async function hasRefusedCloudPush(
	db: DbQueryClient,
	attempt: WorkAttempt,
): Promise<boolean> {
	const [saved] = await db
		.select({ id: workItemComments.id })
		.from(workItemComments)
		.where(savedPush(attempt))
		.limit(1);
	return Boolean(saved);
}

export async function readSavedCloudPush(
	db: DbQueryClient,
	item: WorkItem,
	attempt: WorkAttempt,
): Promise<CloudPushHandoff | undefined> {
	if (
		item.disposition !== "accepted" ||
		item.workKind !== "coding" ||
		item.handedInAt ||
		item.riskLevel === "critical" ||
		!(runnerQueued(item) || heldByTedi(item, attempt)) ||
		item.metadata?.onlyExecutor === true ||
		item.metadata?.needsOwner ||
		item.dispatchState === "held" ||
		item.metadata?.runBlock ||
		item.metadata?.requiredExecutor ||
		item.metadata?.executorRequirement ||
		item.metadata?.reviewStep
	)
		return;
	const lane = item.metadata?.laneDispatch;
	const pinnedRepo = isRecord(lane) ? lane.repository : undefined;
	const sourceRepo = item.provenance?.githubFullName;
	if (
		[pinnedRepo, sourceRepo].some(
			(repo) => repo && repo !== RUNNER_ONLY_REPOSITORY,
		)
	)
		return;
	const admission = await getWorkAttemptRepositoryAdmission(db, attempt);
	if (
		admission?.workItemVersion !== item.version ||
		admission.admissionSpecRevision !== item.admissionSpecRevision
	)
		return;
	const comments = workItemComments;
	// Bundle parts are written in order. Only the last part makes it eligible.
	const receipts = await db
		.select({ metadata: comments.metadata })
		.from(comments)
		.where(
			and(
				savedPush(attempt),
				sql`${jsonRead(comments.metadata, ["part"])} = ${jsonRead(comments.metadata, ["parts"])}`,
			),
		)
		.limit(2);
	// A refused push of multiple different tips has no unambiguous successor.
	if (receipts.length !== 1) return;
	const metadata = receipts[0]?.metadata;
	const details = metadata?.cloudHandoff;
	if (!details || typeof details !== "object" || Array.isArray(details)) return;
	const parsed = CloudPushHandoffSchema.safeParse({
		attemptId: details.attemptId,
		workVersion: item.version,
		commitSha: metadata?.commitSha,
		baseSha: details.baseSha,
		parts: metadata?.parts,
	});
	return parsed.data;
}

/** Release and route in the same batch as the winning Attempt settlement. */
export function buildCloudPushHandoffStatement(
	db: DbQueryClient,
	item: WorkItem,
	attempt: WorkAttempt,
	handoff: CloudPushHandoff,
	winner: SQL,
	at: string,
) {
	const pinnedRepository = jsonRead(workItems.metadata, [
		"laneDispatch",
		"repository",
	]);
	const provenanceRepository = jsonRead(workItems.provenance, [
		"githubFullName",
	]);
	const otherRepository = (value: SQL) =>
		sql`coalesce(nullif(${value}, ''), ${RUNNER_ONLY_REPOSITORY}) <> ${RUNNER_ONLY_REPOSITORY}`;
	const keepsRunner = runnerQueued(item);
	const fence = and(
		eq(workItems.orgId, item.orgId),
		eq(workItems.id, item.id),
		eq(workItems.version, handoff.workVersion),
		eq(workItems.admissionSpecRevision, item.admissionSpecRevision),
		eq(workItems.disposition, "accepted"),
		eq(workItems.executorType, item.executorType!),
		eq(workItems.executorId, item.executorId!),
		sql`${workItems.dispatchState} IS DISTINCT FROM 'held'`,
		sql`NOT (${otherRepository(pinnedRepository)} OR ${otherRepository(provenanceRepository)})`,
		keepsRunner || heldByTedi(item, attempt) ? undefined : sql`false`,
	)!;
	const executor = {
		type: "external_agent" as const,
		id: keepsRunner ? item.executorId! : "any-local",
	};
	const statement = db
		.update(workItems)
		.set({
			executorType: executor.type,
			executorId: executor.id,
			dispatchState: "ready",
			updatedAt: at,
			metadata: jsonWrite(
				jsonWrite(workItems.metadata, ["cloudPushHandoff"], handoff),
				["laneDispatch", "repository"],
				RUNNER_ONLY_REPOSITORY,
			),
		})
		.where(and(fence, winner));
	return {
		fence: sql`EXISTS (SELECT 1 FROM ${workItems} WHERE ${fence} FOR UPDATE)`,
		statements: keepsRunner
			? [statement]
			: [
					statement,
					lifecycleEventInsert(db, {
						orgId: item.orgId,
						workItemId: item.id,
						disposition: "accepted",
						expectedVersion: handoff.workVersion,
						eventType: WORK_ASSIGNED_EVENT_TYPE,
						actor: { type: "system", id: "home" },
						occurredAt: at,
						payload: workAssignmentPayload(executor, item),
						after: winner,
					}),
				],
	};
}
