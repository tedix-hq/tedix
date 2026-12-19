import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { anyIds } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { osWorkspaceEvents as d1OsWorkspaceEvents } from "../../schema/os-collaborators";
import {
	type OsGadgetExecutionRow,
	osGadgetExecutions as d1OsGadgetExecutions,
} from "../../schema/os-gadget-executions";
import { osWorkspaces as d1OsWorkspaces } from "../../schema/os-workspaces";
import { announceOsWorkspaceChange } from "../os-workspace-events";
import type {
	ClaimApprovedOsGadgetExecutionParams,
	FailClaimedOsGadgetExecutionParams,
	RecordOsGadgetDispatchParams,
	SettleAwaitingApprovalOsGadgetExecutionParams,
} from "./execution-types";

/** Receipt statuses a linked skill run can still move. */
const RUN_SETTLEABLE_STATUSES = ["queued", "running", "paused"] as const;

export interface SettleOsGadgetExecutionFromRunParams {
	organizationId: string;
	runId: string;
	status: "running" | "paused" | "completed" | "failed" | "canceled";
	/** JSON string: run result recorded at settlement. */
	output?: string | null;
	error?: string | null;
	/** JSON string: run cost summary recorded at settlement. */
	costs?: string | null;
	/** JSON string: array of artifact/evidence references from run evidence. */
	evidenceRefs?: string | null;
	traceBundleId?: string | null;
	executionEpoch?: number;
}

/**
 * Claim a parked receipt before the external runtime call. The deterministic
 * run id and billing reservation are durable retry state: after this CAS,
 * retries re-dispatch the same run rather than creating another one.
 */
export async function claimApprovedOsGadgetExecution(
	db: DbQueryClient,
	params: ClaimApprovedOsGadgetExecutionParams,
): Promise<OsGadgetExecutionRow | undefined> {
	const osGadgetExecutions = coreTable(db, d1OsGadgetExecutions);
	const [row] = await db
		.update(osGadgetExecutions)
		.set({
			status: "queued",
			runId: params.runId,
			billingReservationId: params.billingReservationId,
			policyDecision: params.policyDecision,
			resourceAccessEnvelope: params.resourceAccessEnvelope,
		})
		.where(
			and(
				eq(osGadgetExecutions.organizationId, params.organizationId),
				eq(osGadgetExecutions.id, params.executionId),
				eq(osGadgetExecutions.status, "awaiting_approval"),
			),
		)
		.returning();
	if (row) await announceOsWorkspaceChange(db, row.workspaceId, "runs");
	return row;
}

/**
 * Record the runtime response for a claimed receipt. Matching both the
 * receipt id and deterministic run id prevents a late response from attaching
 * lineage to another claim; `workflow_instance_id IS NULL` makes replay a no-op.
 */
export async function recordOsGadgetDispatch(
	db: DbQueryClient,
	params: RecordOsGadgetDispatchParams,
): Promise<OsGadgetExecutionRow | undefined> {
	const osGadgetExecutions = coreTable(db, d1OsGadgetExecutions);
	const terminal =
		params.status === "completed" ||
		params.status === "failed" ||
		params.status === "canceled";
	const [row] = await db
		.update(osGadgetExecutions)
		.set({
			status: params.status,
			workflowInstanceId: params.workflowInstanceId,
			executionEpoch: params.executionEpoch,
			...(terminal ? { completedAt: new Date().toISOString() } : {}),
		})
		.where(
			and(
				eq(osGadgetExecutions.organizationId, params.organizationId),
				eq(osGadgetExecutions.id, params.executionId),
				eq(osGadgetExecutions.runId, params.runId),
				isNull(osGadgetExecutions.workflowInstanceId),
				eq(osGadgetExecutions.status, "queued"),
			),
		)
		.returning();
	if (row) await announceOsWorkspaceChange(db, row.workspaceId, "runs");
	return row;
}

/** Terminalize a parked receipt from a rejection, expiry, or failed recheck. */
export async function settleAwaitingApprovalOsGadgetExecution(
	db: DbQueryClient,
	params: SettleAwaitingApprovalOsGadgetExecutionParams,
): Promise<OsGadgetExecutionRow | undefined> {
	const osGadgetExecutions = coreTable(db, d1OsGadgetExecutions);
	const [row] = await db
		.update(osGadgetExecutions)
		.set({
			status: params.status,
			error: params.error,
			policyDecision: params.policyDecision,
			completedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(osGadgetExecutions.organizationId, params.organizationId),
				eq(osGadgetExecutions.id, params.executionId),
				eq(osGadgetExecutions.status, "awaiting_approval"),
			),
		)
		.returning();
	if (row) await announceOsWorkspaceChange(db, row.workspaceId, "runs");
	return row;
}

/** Mark a claimed dispatch failed only while no runtime response was recorded. */
export async function failClaimedOsGadgetExecution(
	db: DbQueryClient,
	params: FailClaimedOsGadgetExecutionParams,
): Promise<OsGadgetExecutionRow | undefined> {
	const osGadgetExecutions = coreTable(db, d1OsGadgetExecutions);
	const [row] = await db
		.update(osGadgetExecutions)
		.set({
			status: "failed",
			error: params.error,
			completedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(osGadgetExecutions.organizationId, params.organizationId),
				eq(osGadgetExecutions.id, params.executionId),
				eq(osGadgetExecutions.runId, params.runId),
				eq(osGadgetExecutions.status, "queued"),
				isNull(osGadgetExecutions.workflowInstanceId),
			),
		)
		.returning();
	if (row) await announceOsWorkspaceChange(db, row.workspaceId, "runs");
	return row;
}

/**
 * Settle (or sync) every receipt pinned to a dispatched skill run from run
 * evidence — the runtime-status reconciliation entry point. Only receipts
 * still in a run-settleable state (queued/running/paused) move; terminal
 * receipts are immutable audit evidence. Terminal statuses stamp
 * `completed_at`; the lifecycle statuses (`running`/`paused`) sync state
 * without settling.
 */
export async function settleOsGadgetExecutionFromRun(
	db: DbQueryClient,
	params: SettleOsGadgetExecutionFromRunParams,
): Promise<OsGadgetExecutionRow[]> {
	const osGadgetExecutions = coreTable(db, d1OsGadgetExecutions);
	const osWorkspaceEvents = coreTable(db, d1OsWorkspaceEvents);
	const osWorkspaces = coreTable(db, d1OsWorkspaces);
	const terminal =
		params.status === "completed" ||
		params.status === "failed" ||
		params.status === "canceled";
	const rows = await db
		.update(osGadgetExecutions)
		.set({
			status: params.status,
			...(params.output !== undefined ? { output: params.output } : {}),
			...(params.error !== undefined ? { error: params.error } : {}),
			...(params.costs !== undefined ? { costs: params.costs } : {}),
			...(params.evidenceRefs !== undefined
				? { evidenceRefs: params.evidenceRefs }
				: {}),
			...(params.traceBundleId !== undefined
				? { traceBundleId: params.traceBundleId }
				: {}),
			...(params.executionEpoch !== undefined
				? { executionEpoch: params.executionEpoch }
				: {}),
			...(terminal ? { completedAt: new Date().toISOString() } : {}),
		})
		.where(
			and(
				eq(osGadgetExecutions.organizationId, params.organizationId),
				eq(osGadgetExecutions.runId, params.runId),
				inArray(osGadgetExecutions.status, [...RUN_SETTLEABLE_STATUSES]),
			),
		)
		.returning();
	if (rows.length) {
		try {
			await db.insert(osWorkspaceEvents).select(
				db
					.select({
						organizationId: osWorkspaces.organizationId,
						workspaceId: osWorkspaces.id,
						kind: sql<"runs">`'runs'`.as("kind"),
					})
					.from(osWorkspaces)
					.where(
						and(
							eq(osWorkspaces.organizationId, params.organizationId),
							anyIds(db, osWorkspaces.id, [
								...new Set(rows.map((row) => row.workspaceId)),
							]),
						),
					),
			);
		} catch {
			// Hints follow committed writes and must not fail their settlement.
		}
	}
	return rows;
}
