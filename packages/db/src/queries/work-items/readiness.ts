import type { DbQueryClient } from "../../query-client";
import type {
	WorkItemPriority,
	WorkItemReadiness,
} from "../../schema/work-item-enums";
import type { WorkItem } from "../../schema/work-items";
import { readLaneFailureRetry } from "./lane-failure-decisions";
import {
	loadReadinessCapacities,
	type ReadinessParams,
} from "./readiness-capacities";
import { deriveReadiness } from "./readiness-projection";

export interface WorkItemReadinessReason {
	code: Exclude<WorkItemReadiness, "ready">;
	detail: string;
}
export type WorkItemReadinessGateName =
	| "disposition"
	| "purpose"
	| "dependencies"
	| "capabilities"
	| "approvals"
	| "risk"
	| "budget"
	| "task_contract"
	| "resources"
	| "attempt"
	| "not_before";
export interface WorkItemReadinessGate {
	gate: WorkItemReadinessGateName;
	evaluation: "passed" | "failed" | "unknown";
	detail: string;
}
export interface WorkItemReadinessResult {
	workItemId: string;
	state: WorkItemReadiness;
	ready: boolean;
	reassignmentWait?: string;
	reasons: WorkItemReadinessReason[];
	/** Distinguishes list summary reasons that share a readiness state. */
	listReason?: string;
	attemptLimitReached?: true;
	/** Present when the run limit shared with child Work is why it cannot start. */
	runLimit?: { workItemVersion: number; used: number; limit: number };
	derivedAt: string;
	gates: WorkItemReadinessGate[];
}

export interface WorkItemReadinessProjectionCursor {
	createdAt: string;
	id: string;
	/** Continues the default priority-ordered queue; absent in chronological reads. */
	priority?: WorkItemPriority;
}

export type WorkItemReadinessProjectionSummary = Pick<
	WorkItem,
	| "id"
	| "title"
	| "disposition"
	| "workKind"
	| "riskLevel"
	| "priority"
	| "projectId"
	| "accountableOwnerType"
	| "accountableOwnerId"
	| "createdAt"
	| "updatedAt"
	| "version"
>;

export interface WorkItemReadinessProjectionRow {
	workItem: WorkItemReadinessProjectionSummary;
	readiness: WorkItemReadinessResult;
	hasLiveAttempt: boolean;
}

export async function deriveWorkItemReadiness(
	db: DbQueryClient,
	params: ReadinessParams,
): Promise<WorkItemReadinessResult> {
	return (
		await deriveWorkItemsReadiness(db, {
			...params,
			workItemIds: [params.workItemId],
		})
	)[0]!;
}

export async function deriveWorkItemsReadiness(
	db: DbQueryClient,
	params: Omit<ReadinessParams, "workItemId"> & { workItemIds: string[] },
): Promise<WorkItemReadinessResult[]> {
	const derivedAt = params.derivedAt ?? new Date().toISOString();
	const capacities = await loadReadinessCapacities(db, {
		...params,
		derivedAt,
	});
	return Promise.all(
		params.workItemIds.map((workItemId, index) =>
			deriveReadiness(
				db,
				{ ...params, workItemId, derivedAt },
				capacities[index],
			),
		),
	);
}

/** Reuse the scoped Work row for executor preview instead of reading it twice. */
export async function readWorkItemReadiness(
	db: DbQueryClient,
	params: ReadinessParams,
) {
	const derivedAt = params.derivedAt ?? new Date().toISOString();
	const [capacity] = await loadReadinessCapacities(db, {
		...params,
		derivedAt,
		workItemIds: [params.workItemId],
	});
	if (!capacity) return null;
	const readiness = await deriveReadiness(
		db,
		{ ...params, derivedAt },
		capacity,
	);
	const laneRetry =
		readiness.listReason === "failure_limit" && capacity.latestTaskFailureId
			? await readLaneFailureRetry(db, {
					orgId: params.orgId,
					workItemId: params.workItemId,
					workItemVersion: capacity.item.version,
					now: derivedAt,
				})
			: undefined;
	return {
		workItem: capacity.item,
		readiness: laneRetry ? { ...readiness, laneRetry } : readiness,
	};
}
