/**
 * Bounded live repository inspections for external-agent lane runs. A viewer
 * creates a short-lived request bound to the authoritative Attempt; the runner
 * holding that Attempt receives the claim with its next step report and
 * answers it once. Neither side can retarget a request: the insert fences on
 * the live external-agent Attempt, the claims are handed only to the Attempt's
 * own reports, and the report write re-checks the recorded executor identity.
 */

import { and, desc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import {
	workAttemptInspections as d1WorkAttemptInspections,
	type WorkAttemptInspectionOperation,
	type WorkAttemptInspectionRow,
} from "../../schema/work-attempt-activity";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";
import { ACTIVE_ATTEMPT_STATES } from "./factory-state";

export interface RequestWorkAttemptInspectionParams {
	orgId: string;
	workItemId: string;
	attemptId: string;
	/** Idempotency key chosen by the requester; a retry reuses the same row. */
	clientRequestId: string;
	operation: WorkAttemptInspectionOperation;
	path?: string;
	/** Repository identity bound to the Work Item's provenance, when it has one. */
	repository?: string;
	machineName?: string;
	expiresAt: string;
	at?: string;
}

/**
 * Store an inspection request under the same live-Attempt fence as heartbeat
 * and message writes. Null when the Attempt is not a live external-agent
 * Attempt of this Work Item — no row is created outside that authority. A
 * repeat with the same clientRequestId returns the stored request.
 */
export async function requestWorkAttemptInspection(
	db: DbQueryClient,
	params: RequestWorkAttemptInspectionParams,
): Promise<WorkAttemptInspectionRow | null> {
	const at = params.at ?? new Date().toISOString();
	const id = crypto.randomUUID();
	const workAttemptInspections = coreTable(db, d1WorkAttemptInspections);
	const workAttempts = coreTable(db, d1WorkAttempts);
	const insert = db.insert(workAttemptInspections).select(
		db
			.select({
				id: sql<string>`${id}`.as("inspection_id"),
				orgId: workAttempts.orgId,
				workItemId: workAttempts.workItemId,
				attemptId: workAttempts.id,
				executorId: workAttempts.executorId,
				executorSessionId: workAttempts.executorSessionId,
				externalSessionKey: workAttempts.externalSessionKey,
				machineName: sql<string | null>`${params.machineName ?? null}`.as(
					"machine_name",
				),
				repository: sql<string | null>`${params.repository ?? null}`.as(
					"repository",
				),
				operation: sql<WorkAttemptInspectionOperation>`${params.operation}`.as(
					"inspection_operation",
				),
				path: sql<string | null>`${params.path ?? null}`.as("inspection_path"),
				status: sql<"requested">`'requested'`.as("inspection_status"),
				resultJson: sql<null>`NULL`.as("result_json"),
				clientRequestId: sql<string>`${params.clientRequestId}`.as(
					"client_request_id",
				),
				createdAt: sql<string>`${at}`.as("created_at"),
				claimedAt: sql<null>`NULL`.as("claimed_at"),
				reportedAt: sql<null>`NULL`.as("reported_at"),
				expiresAt: sql<string>`${params.expiresAt}`.as("expires_at"),
			})
			.from(workAttempts)
			.where(
				and(
					eq(workAttempts.orgId, params.orgId),
					eq(workAttempts.workItemId, params.workItemId),
					eq(workAttempts.id, params.attemptId),
					eq(workAttempts.executorType, "external_agent"),
					inArray(workAttempts.runtimeState, ACTIVE_ATTEMPT_STATES),
					isNull(workAttempts.outcome),
					gt(workAttempts.expiresAt, at),
					sql`NOT EXISTS (
						SELECT 1 FROM work_attempts successor
						WHERE successor.work_item_id = ${workAttempts.workItemId}
						AND successor.org_id = ${workAttempts.orgId}
						AND successor.attempt_number > ${workAttempts.attemptNumber}
					)`,
				),
			),
	);
	const [row] = await insert
		.onConflictDoNothing({
			target: [
				workAttemptInspections.orgId,
				workAttemptInspections.workItemId,
				workAttemptInspections.clientRequestId,
			],
		})
		.returning();
	if (row) return row;
	const [prior] = await db
		.select()
		.from(workAttemptInspections)
		.where(
			and(
				eq(workAttemptInspections.orgId, params.orgId),
				eq(workAttemptInspections.workItemId, params.workItemId),
				eq(workAttemptInspections.clientRequestId, params.clientRequestId),
			),
		)
		.limit(1);
	return prior ?? null;
}

/**
 * The newest request of one operation a viewer's retry should follow: an
 * unexpired claim still waiting for its runner answer, or one the runner
 * answered at or after `reportedSince`. A retry after a timed-out call then
 * reads the answer its first call asked for instead of starting a new claim.
 */
export async function findReusableWorkAttemptInspection(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		attemptId: string;
		operation: WorkAttemptInspectionOperation;
		path?: string;
		reportedSince: string;
		at?: string;
	},
): Promise<WorkAttemptInspectionRow | null> {
	const at = params.at ?? new Date().toISOString();
	const workAttemptInspections = coreTable(db, d1WorkAttemptInspections);
	const [row] = await db
		.select()
		.from(workAttemptInspections)
		.where(
			and(
				eq(workAttemptInspections.orgId, params.orgId),
				eq(workAttemptInspections.workItemId, params.workItemId),
				eq(workAttemptInspections.attemptId, params.attemptId),
				eq(workAttemptInspections.operation, params.operation),
				params.path === undefined
					? isNull(workAttemptInspections.path)
					: eq(workAttemptInspections.path, params.path),
				or(
					and(
						eq(workAttemptInspections.status, "requested"),
						gt(workAttemptInspections.expiresAt, at),
					),
					and(
						eq(workAttemptInspections.status, "reported"),
						gt(workAttemptInspections.reportedAt, params.reportedSince),
					),
				),
			),
		)
		.orderBy(desc(workAttemptInspections.createdAt))
		.limit(1);
	return row ?? null;
}

export async function getWorkAttemptInspection(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		inspectionId: string;
	},
): Promise<WorkAttemptInspectionRow | null> {
	const workAttemptInspections = coreTable(db, d1WorkAttemptInspections);
	const [row] = await db
		.select()
		.from(workAttemptInspections)
		.where(
			and(
				eq(workAttemptInspections.orgId, params.orgId),
				eq(workAttemptInspections.workItemId, params.workItemId),
				eq(workAttemptInspections.id, params.inspectionId),
			),
		)
		.limit(1);
	return row ?? null;
}

/**
 * Store the runner's bounded answer. Null when the claim is gone, expired,
 * already reported, or the reporting identity is not the executor the request
 * was recorded under.
 */
export async function reportWorkAttemptInspection(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		attemptId: string;
		inspectionId: string;
		executorId: string;
		executorSessionId?: string;
		externalSessionKey?: string;
		result: Record<string, JsonValue>;
		at?: string;
	},
): Promise<WorkAttemptInspectionRow | null> {
	const at = params.at ?? new Date().toISOString();
	const workAttemptInspections = coreTable(db, d1WorkAttemptInspections);
	const [row] = await db
		.update(workAttemptInspections)
		.set({
			status: "reported",
			resultJson: params.result,
			reportedAt: at,
		})
		.where(
			and(
				eq(workAttemptInspections.id, params.inspectionId),
				eq(workAttemptInspections.orgId, params.orgId),
				eq(workAttemptInspections.workItemId, params.workItemId),
				eq(workAttemptInspections.attemptId, params.attemptId),
				eq(workAttemptInspections.executorId, params.executorId),
				params.executorSessionId
					? eq(
							workAttemptInspections.executorSessionId,
							params.executorSessionId,
						)
					: isNull(workAttemptInspections.executorSessionId),
				params.externalSessionKey
					? eq(
							workAttemptInspections.externalSessionKey,
							params.externalSessionKey,
						)
					: isNull(workAttemptInspections.externalSessionKey),
				eq(workAttemptInspections.status, "requested"),
				gt(workAttemptInspections.expiresAt, at),
			),
		)
		.returning();
	return row ?? null;
}
