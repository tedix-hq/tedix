import { coreTable } from "../core-store/client";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import {
	type GraphProjectionMaintenanceEnvironment,
	type GraphProjectionMaintenanceOperation,
	type GraphProjectionMaintenanceRun,
	graphProjectionMaintenanceRuns as d1GraphProjectionMaintenanceRuns,
} from "../schema/graph-projection";
import {
	type CommitGraphProjectionMaintenanceGdsSuccessInput,
	writeGraphProjectionMaintenanceCanceled,
	writeGraphProjectionMaintenanceFailed,
	writeGraphProjectionMaintenanceGdsSuccess,
} from "./graph-projection-maintenance-terminal";

export class GraphProjectionMaintenanceIdempotencyError extends Error {
	constructor() {
		super("Idempotency key is already bound to a different graph operation");
		this.name = "GraphProjectionMaintenanceIdempotencyError";
	}
}

export async function reserveGraphProjectionMaintenanceRun(
	db: DbClient,
	input: {
		id: string;
		runtimeEnvironment: GraphProjectionMaintenanceEnvironment;
		organizationId: string;
		operation: GraphProjectionMaintenanceOperation;
		idempotencyKey: string;
		requestFingerprint: string;
	},
): Promise<{ run: GraphProjectionMaintenanceRun; deduplicated: boolean }> {
	const graphProjectionMaintenanceRuns = coreTable(
		db,
		d1GraphProjectionMaintenanceRuns,
	);
	const now = new Date().toISOString();
	const insert = db
		.insert(graphProjectionMaintenanceRuns)
		.values({
			id: input.id,
			runtimeEnvironment: input.runtimeEnvironment,
			organizationId: input.organizationId,
			operation: input.operation,
			idempotencyKey: input.idempotencyKey,
			requestFingerprint: input.requestFingerprint,
			workflowId: input.id,
			status: "queued",
			createdAt: now,
			updatedAt: now,
		})
		.onConflictDoNothing({
			target: [
				graphProjectionMaintenanceRuns.runtimeEnvironment,
				graphProjectionMaintenanceRuns.organizationId,
				graphProjectionMaintenanceRuns.idempotencyKey,
			],
		})
		.returning({ id: graphProjectionMaintenanceRuns.id });
	const read = db
		.select()
		.from(graphProjectionMaintenanceRuns)
		.where(
			and(
				eq(
					graphProjectionMaintenanceRuns.runtimeEnvironment,
					input.runtimeEnvironment,
				),
				eq(graphProjectionMaintenanceRuns.organizationId, input.organizationId),
				eq(graphProjectionMaintenanceRuns.idempotencyKey, input.idempotencyKey),
			),
		)
		.limit(1);
	const [inserted, runs] = await db.batch([insert, read]);
	const run = runs[0];
	if (!run) {
		throw new Error("Failed to reserve graph projection maintenance run");
	}
	if (
		run.operation !== input.operation ||
		run.requestFingerprint !== input.requestFingerprint
	) {
		throw new GraphProjectionMaintenanceIdempotencyError();
	}
	return { run, deduplicated: inserted.length === 0 };
}

export async function getGraphProjectionMaintenanceRun(
	db: DbClient,
	runtimeEnvironment: GraphProjectionMaintenanceEnvironment,
	organizationId: string,
	id: string,
): Promise<GraphProjectionMaintenanceRun | null> {
	const graphProjectionMaintenanceRuns = coreTable(
		db,
		d1GraphProjectionMaintenanceRuns,
	);
	const [run] = await db
		.select()
		.from(graphProjectionMaintenanceRuns)
		.where(
			and(
				eq(graphProjectionMaintenanceRuns.id, id),
				eq(
					graphProjectionMaintenanceRuns.runtimeEnvironment,
					runtimeEnvironment,
				),
				eq(graphProjectionMaintenanceRuns.organizationId, organizationId),
			),
		)
		.limit(1);
	return run ?? null;
}

/** Queued, running and cancel-requested runs for one organization, newest first. */
export async function listActiveGraphProjectionMaintenanceRuns(
	db: DbClient,
	runtimeEnvironment: GraphProjectionMaintenanceEnvironment,
	organizationId: string,
	limit = 25,
): Promise<GraphProjectionMaintenanceRun[]> {
	const graphProjectionMaintenanceRuns = coreTable(
		db,
		d1GraphProjectionMaintenanceRuns,
	);
	return db
		.select()
		.from(graphProjectionMaintenanceRuns)
		.where(
			and(
				eq(
					graphProjectionMaintenanceRuns.runtimeEnvironment,
					runtimeEnvironment,
				),
				eq(graphProjectionMaintenanceRuns.organizationId, organizationId),
				inArray(graphProjectionMaintenanceRuns.status, [
					"queued",
					"running",
					"cancel_requested",
				]),
			),
		)
		.orderBy(
			desc(graphProjectionMaintenanceRuns.createdAt),
			desc(graphProjectionMaintenanceRuns.id),
		)
		.limit(Math.min(100, Math.max(1, Math.trunc(limit) || 1)));
}

export async function markGraphProjectionMaintenanceRunning(
	db: DbClient,
	runtimeEnvironment: GraphProjectionMaintenanceEnvironment,
	organizationId: string,
	id: string,
): Promise<GraphProjectionMaintenanceRun | null> {
	const graphProjectionMaintenanceRuns = coreTable(
		db,
		d1GraphProjectionMaintenanceRuns,
	);
	const now = new Date().toISOString();
	await db
		.update(graphProjectionMaintenanceRuns)
		.set({
			status: "running",
			startedAt: sql`COALESCE(${graphProjectionMaintenanceRuns.startedAt}, ${now})`,
			updatedAt: now,
			error: null,
		})
		.where(
			and(
				eq(graphProjectionMaintenanceRuns.id, id),
				eq(
					graphProjectionMaintenanceRuns.runtimeEnvironment,
					runtimeEnvironment,
				),
				eq(graphProjectionMaintenanceRuns.organizationId, organizationId),
				inArray(graphProjectionMaintenanceRuns.status, ["queued", "running"]),
			),
		);
	return getGraphProjectionMaintenanceRun(
		db,
		runtimeEnvironment,
		organizationId,
		id,
	);
}

export async function requestGraphProjectionMaintenanceCancel(
	db: DbClient,
	runtimeEnvironment: GraphProjectionMaintenanceEnvironment,
	organizationId: string,
	id: string,
	reason: string,
): Promise<GraphProjectionMaintenanceRun | null> {
	const graphProjectionMaintenanceRuns = coreTable(
		db,
		d1GraphProjectionMaintenanceRuns,
	);
	const now = new Date().toISOString();
	await db
		.update(graphProjectionMaintenanceRuns)
		.set({
			status: "cancel_requested",
			cancelReason: reason,
			cancelRequestedAt: now,
			updatedAt: now,
		})
		.where(
			and(
				eq(graphProjectionMaintenanceRuns.id, id),
				eq(
					graphProjectionMaintenanceRuns.runtimeEnvironment,
					runtimeEnvironment,
				),
				eq(graphProjectionMaintenanceRuns.organizationId, organizationId),
				inArray(graphProjectionMaintenanceRuns.status, ["queued", "running"]),
			),
		);
	return getGraphProjectionMaintenanceRun(
		db,
		runtimeEnvironment,
		organizationId,
		id,
	);
}

export function commitGraphProjectionMaintenanceGdsSuccess(
	db: DbClient,
	input: CommitGraphProjectionMaintenanceGdsSuccessInput,
): Promise<boolean> {
	return writeGraphProjectionMaintenanceGdsSuccess(db, input);
}

export async function failGraphProjectionMaintenance(
	db: DbClient,
	runtimeEnvironment: GraphProjectionMaintenanceEnvironment,
	organizationId: string,
	id: string,
	error: string,
): Promise<GraphProjectionMaintenanceRun | null> {
	await writeGraphProjectionMaintenanceFailed(
		db,
		runtimeEnvironment,
		organizationId,
		id,
		error,
	);
	return getGraphProjectionMaintenanceRun(
		db,
		runtimeEnvironment,
		organizationId,
		id,
	);
}

export async function cancelGraphProjectionMaintenance(
	db: DbClient,
	runtimeEnvironment: GraphProjectionMaintenanceEnvironment,
	organizationId: string,
	id: string,
): Promise<GraphProjectionMaintenanceRun | null> {
	await writeGraphProjectionMaintenanceCanceled(
		db,
		runtimeEnvironment,
		organizationId,
		id,
	);
	return getGraphProjectionMaintenanceRun(
		db,
		runtimeEnvironment,
		organizationId,
		id,
	);
}
