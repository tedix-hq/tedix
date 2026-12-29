import { jsonRead } from "../../core-store/pg-sql";
import { workAttempts } from "../../schema-pg/tables/work";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { type WorkAttempt } from "../../schema/work-attempts";
import type { WorkItem } from "../../schema/work-items";
import { getWorkAttemptRepositoryAdmission } from "./attempt-repository";
import {
	ACTIVE_ATTEMPT_STATES,
	WorkFactoryError,
	type WorkExecutor,
} from "./factory-state";

async function findAuthoritativeWorkItemAttempt(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		attemptId?: string;
		executor?: WorkExecutor;
		sessionId?: string;
		externalSessionKey?: string;
		at?: string;
	},
) {
	const at = params.at ?? new Date().toISOString();
	return (
		await db
			.select()
			.from(workAttempts)
			.where(
				and(
					params.attemptId === undefined
						? undefined
						: eq(workAttempts.id, params.attemptId),
					eq(workAttempts.orgId, params.orgId),
					eq(workAttempts.workItemId, params.workItemId),
					params.executor
						? eq(workAttempts.executorType, params.executor.type)
						: undefined,
					params.executor
						? eq(workAttempts.executorId, params.executor.id)
						: undefined,
					params.sessionId
						? eq(workAttempts.executorSessionId, params.sessionId)
						: undefined,
					params.externalSessionKey
						? eq(workAttempts.externalSessionKey, params.externalSessionKey)
						: undefined,
					inArray(workAttempts.runtimeState, ACTIVE_ATTEMPT_STATES),
					sql`${workAttempts.expiresAt} > ${at}`,
					sql`NOT EXISTS (SELECT 1 FROM work_attempts successor WHERE successor.org_id=${workAttempts.orgId} AND successor.work_item_id=${workAttempts.workItemId} AND successor.attempt_number>${workAttempts.attemptNumber})`,
				),
			)
			.limit(1)
	)[0];
}

export async function hasAuthoritativeExternalWorkItemAttempt(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		executorId: string;
		sessionId: string;
		externalSessionKey: string;
	},
): Promise<boolean> {
	if (!params.executorId || !params.sessionId || !params.externalSessionKey)
		return false;
	return Boolean(
		await findAuthoritativeWorkItemAttempt(db, {
			orgId: params.orgId,
			workItemId: params.workItemId,
			executor: { type: "external_agent", id: params.executorId },
			sessionId: params.sessionId,
			externalSessionKey: params.externalSessionKey,
		}),
	);
}

export async function getAuthoritativeWorkItemAttempt(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		attemptId: string;
		executor?: WorkExecutor;
		sessionId?: string;
		externalSessionKey?: string;
		at?: string;
	},
): Promise<WorkAttempt> {
	const attempt = params.attemptId
		? await findAuthoritativeWorkItemAttempt(db, params)
		: undefined;
	if (!attempt)
		throw new WorkFactoryError(
			"STALE_ATTEMPT",
			`Attempt ${params.attemptId} is no longer authoritative`,
		);
	if (
		attempt.executorType === "external_agent" &&
		(!params.externalSessionKey ||
			params.externalSessionKey !== attempt.externalSessionKey)
	) {
		throw new WorkFactoryError(
			"STALE_ATTEMPT",
			"External attempt session fence does not match",
		);
	}
	return attempt;
}

export function sameSessionWorkEdits(
	db: DbQueryClient,
	attempt: WorkAttempt,
	fromVersion: number,
	toVersion: number,
) {
	const version = jsonRead(sql`edit.payload`, ["workItemVersion"], "number");
	return sql<boolean>`(${attempt.executorType === "external_agent"}
		AND ${attempt.executorSessionId !== null}
		AND ${attempt.metadata.dispatchVersion === fromVersion}
		AND ${toVersion > fromVersion}
		AND (SELECT count(DISTINCT ${version}) FROM work_events edit
			WHERE edit.org_id = ${attempt.orgId} AND edit.work_item_id = ${attempt.workItemId}
			AND edit.event_type = 'work.specification_updated'
			AND edit.actor_type = 'external_agent' AND edit.actor_id = ${attempt.executorId}
			AND edit.actor_session_id = ${attempt.executorSessionId}
			AND ${version} > ${fromVersion} AND ${version} <= ${toVersion}
		) = ${toVersion - fromVersion})`;
}

export async function attemptSessionEditedWork(
	db: DbQueryClient,
	attempt: WorkAttempt,
	fromVersion: number,
	toVersion: number,
) {
	const [row] = await db
		.select({
			owned: sameSessionWorkEdits(db, attempt, fromVersion, toVersion).as(
				"owned",
			),
		})
		.from(sql`(SELECT 1) AS revision_fence`);
	return Boolean(row?.owned);
}

/** Every intervening revision must be an edit that kept the accepted outcome. */
export async function workEditsPreservedOutcome(
	db: DbQueryClient,
	attempt: WorkAttempt,
	fromVersion: number,
	toVersion: number,
) {
	const version = jsonRead(sql`edit.payload`, ["workItemVersion"], "number");
	const [row] = await db
		.select({
			count: sql<number>`count(DISTINCT ${version})::int`.as("count"),
		})
		.from(sql`work_events edit`)
		.where(sql`edit.org_id = ${attempt.orgId} AND edit.work_item_id = ${attempt.workItemId}
			AND edit.event_type = 'work.specification_updated'
			AND ${version} > ${fromVersion} AND ${version} <= ${toVersion}
			AND NOT (edit.payload -> 'changedFields' ?| ARRAY['doneLooksLike', 'taskContractDeadline', 'workKind', 'runtimeAppProof'])`);
	return row?.count === toVersion - fromVersion;
}

/** Compare against admission, including edits that were later reverted. */
export async function tediTaskTextChanged(
	db: DbQueryClient,
	attempt: WorkAttempt,
	item: Pick<WorkItem, "version">,
): Promise<boolean> {
	if (attempt.executorType !== "tedi" || !attempt.runId) return false;
	const admission = await getWorkAttemptRepositoryAdmission(db, attempt);
	if (!admission || admission.workItemVersion >= item.version) return false;
	const version = jsonRead(sql`edit.payload`, ["workItemVersion"], "number");
	const [edit] = await db
		.select({ changed: sql<boolean>`true`.as("changed") })
		.from(sql`work_events edit`)
		.where(sql`edit.org_id = ${attempt.orgId} AND edit.work_item_id = ${attempt.workItemId}
			AND edit.event_type = 'work.specification_updated'
			AND ${version} > ${admission.workItemVersion} AND ${version} <= ${item.version}
			AND edit.payload -> 'changedFields' ?| ARRAY['title', 'description', 'doneLooksLike']`)
		.limit(1);
	return Boolean(edit?.changed);
}
