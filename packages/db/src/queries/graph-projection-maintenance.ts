import { graphProjectionMaintenanceRuns } from "../schema-pg/tables/memory";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import type {
	GraphProjectionMaintenanceEnvironment,
	GraphProjectionMaintenanceOperation,
	GraphProjectionMaintenanceRun,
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

/** The newest GDS refresh of one organization, whatever its status. */
export async function getLatestGraphGdsRefreshRun(
	db: DbClient,
	runtimeEnvironment: GraphProjectionMaintenanceEnvironment,
	organizationId: string,
): Promise<GraphProjectionMaintenanceRun | null> {
	const [run] = await db
		.select()
		.from(graphProjectionMaintenanceRuns)
		.where(
			and(
				eq(
					graphProjectionMaintenanceRuns.runtimeEnvironment,
					runtimeEnvironment,
				),
				eq(graphProjectionMaintenanceRuns.organizationId, organizationId),
				eq(graphProjectionMaintenanceRuns.operation, "gds_refresh"),
			),
		)
		.orderBy(
			desc(graphProjectionMaintenanceRuns.createdAt),
			desc(graphProjectionMaintenanceRuns.id),
		)
		.limit(1);
	return run ?? null;
}

/**
 * When the GDS results now in Neo4j were computed. A refresh clears the
 * readiness stamp before it changes them and restores it in the transaction
 * that completes its run, so while the stamp is set the newest completed run is
 * the one that wrote them.
 */
export async function getGraphGdsRefreshedAt(
	db: DbClient,
	runtimeEnvironment: GraphProjectionMaintenanceEnvironment,
	organizationId: string,
): Promise<string | null> {
	const [run] = await db
		.select({ completedAt: graphProjectionMaintenanceRuns.completedAt })
		.from(graphProjectionMaintenanceRuns)
		.where(
			and(
				eq(
					graphProjectionMaintenanceRuns.runtimeEnvironment,
					runtimeEnvironment,
				),
				eq(graphProjectionMaintenanceRuns.organizationId, organizationId),
				eq(graphProjectionMaintenanceRuns.status, "completed"),
				eq(graphProjectionMaintenanceRuns.operation, "gds_refresh"),
			),
		)
		.orderBy(desc(graphProjectionMaintenanceRuns.updatedAt))
		.limit(1);
	return run?.completedAt ?? null;
}

/** Queued, running and cancel-requested runs for one organization, newest first. */
export async function listActiveGraphProjectionMaintenanceRuns(
	db: DbClient,
	runtimeEnvironment: GraphProjectionMaintenanceEnvironment,
	organizationId: string,
	limit = 25,
): Promise<GraphProjectionMaintenanceRun[]> {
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

/**
 * Keep the first error of a running operation, so a retry that fails for
 * another reason does not hide it. Success clears it.
 */
export async function keepFirstGraphProjectionMaintenanceError(
	db: DbClient,
	runtimeEnvironment: GraphProjectionMaintenanceEnvironment,
	organizationId: string,
	id: string,
	error: string,
): Promise<void> {
	await db
		.update(graphProjectionMaintenanceRuns)
		.set({ error, updatedAt: new Date().toISOString() })
		.where(
			and(
				eq(graphProjectionMaintenanceRuns.id, id),
				eq(
					graphProjectionMaintenanceRuns.runtimeEnvironment,
					runtimeEnvironment,
				),
				eq(graphProjectionMaintenanceRuns.organizationId, organizationId),
				eq(graphProjectionMaintenanceRuns.status, "running"),
				isNull(graphProjectionMaintenanceRuns.error),
			),
		);
}

export async function requestGraphProjectionMaintenanceCancel(
	db: DbClient,
	runtimeEnvironment: GraphProjectionMaintenanceEnvironment,
	organizationId: string,
	id: string,
	reason: string,
): Promise<GraphProjectionMaintenanceRun | null> {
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
