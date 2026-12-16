import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import {
	GraphProjectionMaintenanceIdempotencyError,
	getGraphProjectionMaintenanceRun,
	reserveGraphProjectionMaintenanceRun,
} from "@tedix/db/queries/graph-projection-maintenance";
import type { GraphProjectionMaintenanceRun } from "@tedix/db/schema/graph-projection";
import { ensureGraphGdsRefreshWorkflow } from "../../../services/graph-gds-maintenance-scheduling";
import { requireOrgId } from "../../org-scope";

// =============================================================================
// GRAPH MAINTENANCE (orphan cleanup, dedup detection, stats)
// =============================================================================

const GRAPH_GDS_TASK_PREFIX = "graph-gds-";

export const GRAPH_GDS_TASK_POLL_INTERVAL_MS = 2_500;

export type GraphGdsTaskStatus =
	| "queued"
	| "running"
	| "cancel_requested"
	| "completed"
	| "failed"
	| "cancelled";

export type GraphGdsTaskResult = {
	operation: "gds_refresh";
	organizationId: string;
	watermark: number;
	epoch: string;
};

export type GraphGdsTask = {
	id: string;
	workflowId: string;
	status: GraphGdsTaskStatus;
	kind?: "gds_refresh";
	createdAt: string;
	startedAt?: string | null;
	lastUpdatedAt: string;
	pollWith: "tasks/get";
	pollIntervalMs: number;
	result: GraphGdsTaskResult | null;
	error: string | null;
};

export function parseGraphGdsTaskResult(
	value: unknown,
	organizationId: string,
): GraphGdsTaskResult | null {
	if (
		typeof value !== "object" ||
		value === null ||
		Array.isArray(value) ||
		(value as Record<string, unknown>).operation !== "gds_refresh" ||
		(value as Record<string, unknown>).organizationId !== organizationId ||
		typeof (value as Record<string, unknown>).watermark !== "number" ||
		typeof (value as Record<string, unknown>).epoch !== "string"
	) {
		return null;
	}
	const record = value as Record<string, unknown>;
	return {
		operation: "gds_refresh",
		organizationId: record.organizationId as string,
		watermark: record.watermark as number,
		epoch: record.epoch as string,
	};
}

export async function graphGdsTaskId(
	runtimeEnvironment: "development" | "staging" | "production",
	organizationId: string,
	idempotencyKey: string,
): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(
			`${runtimeEnvironment}\u0000${organizationId}\u0000${idempotencyKey}`,
		),
	);
	const hex = [...new Uint8Array(digest)]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	return `${GRAPH_GDS_TASK_PREFIX}${hex}`;
}

export function graphGdsTaskFromRun(
	row: GraphProjectionMaintenanceRun,
): GraphGdsTask {
	let status = row.status === "canceled" ? "cancelled" : row.status;
	const completedResult =
		status === "completed"
			? parseGraphGdsTaskResult(row.result, row.organizationId)
			: null;
	if (status === "completed" && !completedResult) {
		status = "failed";
	}
	return {
		id: row.id,
		workflowId: row.workflowId,
		status: status as GraphGdsTaskStatus,
		kind: "gds_refresh",
		createdAt: row.createdAt,
		startedAt: row.startedAt,
		lastUpdatedAt: row.updatedAt,
		pollWith: "tasks/get",
		pollIntervalMs: GRAPH_GDS_TASK_POLL_INTERVAL_MS,
		result: status === "completed" ? completedResult : null,
		error:
			status === "failed"
				? (row.error ??
					(row.status === "completed"
						? "GDS refresh completed without a valid atomic receipt"
						: "GDS refresh failed"))
				: null,
	};
}

export function validateGraphGdsMaintenanceRequest(input: {
	operations: readonly string[];
	idempotencyKey?: string;
}): void {
	if (!input.operations.includes("reindex")) return;
	if (input.operations.length !== 1) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"reindex must be requested alone because it starts a durable asynchronous operation",
		);
	}
	if (!input.idempotencyKey) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"reindex requires a caller-stable idempotencyKey",
		);
	}
}

export async function graphGdsTaskForOrg(
	context: BaseContext,
	taskId: string,
): Promise<GraphGdsTask> {
	const organizationId = requireOrgId(context);
	if (!taskId.startsWith(GRAPH_GDS_TASK_PREFIX)) {
		throw createError(ErrorCodes.NOT_FOUND, "Graph GDS task not found");
	}
	const row = await getGraphProjectionMaintenanceRun(
		context.db,
		context.env.ENVIRONMENT,
		organizationId,
		taskId,
	);
	if (row?.operation !== "gds_refresh" || row.workflowId !== taskId) {
		throw createError(ErrorCodes.NOT_FOUND, "Graph GDS task not found");
	}
	return graphGdsTaskFromRun(row);
}

export async function startGraphGdsTask(
	context: BaseContext,
	idempotencyKey: string,
): Promise<{
	task: GraphGdsTask;
	deduplicated: boolean;
}> {
	const organizationId = requireOrgId(context);
	const stableKey = idempotencyKey;
	const taskId = await graphGdsTaskId(
		context.env.ENVIRONMENT,
		organizationId,
		stableKey,
	);
	let reserved: Awaited<
		ReturnType<typeof reserveGraphProjectionMaintenanceRun>
	>;
	try {
		reserved = await reserveGraphProjectionMaintenanceRun(context.db, {
			id: taskId,
			runtimeEnvironment: context.env.ENVIRONMENT,
			organizationId,
			operation: "gds_refresh",
			idempotencyKey: stableKey,
			requestFingerprint: "gds_refresh:v1",
		});
	} catch (error) {
		if (error instanceof GraphProjectionMaintenanceIdempotencyError) {
			throw createError(ErrorCodes.CONFLICT, error.message);
		}
		throw error;
	}
	await ensureGraphGdsRefreshWorkflow(
		context.env.GRAPH_GDS_REFRESH_WORKFLOW,
		{
			id: taskId,
			runtimeEnvironment: context.env.ENVIRONMENT,
			organizationId,
			source: "mcp",
		},
		{
			// The successful first reservation proves this is a new deterministic
			// id, so avoid an unnecessary provider status round-trip on the latency
			// critical start path. Replays still reconcile before creating.
			preferCreate: !reserved.deduplicated,
		},
	);
	return {
		task: graphGdsTaskFromRun(reserved.run),
		deduplicated: reserved.deduplicated,
	};
}
