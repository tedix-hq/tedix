import {
	graphProjectionConsumers,
	graphProjectionMaintenanceRuns,
	graphProjectionReadiness,
} from "../schema-pg/core";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import {
	GRAPH_PROJECTION_OUTBOX_PENDING_REASON,
	type GraphProjectionMaintenanceEnvironment,
} from "../schema/graph-projection";

export type CommitGraphProjectionMaintenanceGdsSuccessInput = {
	runtimeEnvironment: GraphProjectionMaintenanceEnvironment;
	organizationId: string;
	id: string;
	watermark: number;
	epoch: string;
	/** The refresh's projection lease; success needs it to still be held. */
	leaseToken: string;
	result: Record<string, JsonValue>;
};

/**
 * Atomically publish GDS freshness and the terminal task receipt.
 *
 * Besides cancel/run ownership, the transaction fences the exact consumer
 * cursor, the projection epoch and the refresh's unexpired lease. Newer outbox
 * events do not block it: they are not in Neo4j until a drain takes the lease,
 * so the stamp stays true for its watermark. Only the GDS columns change, so
 * the waiting mark those events leave on the readiness row stays.
 */
export async function writeGraphProjectionMaintenanceGdsSuccess(
	db: DbClient,
	input: CommitGraphProjectionMaintenanceGdsSuccessInput,
): Promise<boolean> {
	const now = new Date().toISOString();
	const runningGuard = sql`EXISTS (
		SELECT 1
		FROM ${graphProjectionMaintenanceRuns} AS maintenance_run
		WHERE maintenance_run.id = ${input.id}
			AND maintenance_run.runtime_environment = ${input.runtimeEnvironment}
			AND maintenance_run.organization_id = ${input.organizationId}
			AND maintenance_run.status = 'running'
	)`;
	const stableSnapshotGuard = sql`EXISTS (
			SELECT 1
			FROM ${graphProjectionConsumers} AS consumer
			WHERE consumer.organization_id = ${input.organizationId}
				AND consumer.last_projected_sequence = ${input.watermark}
				AND consumer.lease_token = ${input.leaseToken}
				AND consumer.lease_until > ${now}
		)`;
	const [readinessRows, runRows] = await db.batch([
		db
			.update(graphProjectionReadiness)
			.set({
				gdsWatermark: input.watermark,
				gdsEpoch: input.epoch,
				updatedAt: now,
			})
			.where(
				and(
					eq(graphProjectionReadiness.organizationId, input.organizationId),
					or(
						eq(graphProjectionReadiness.state, "ready"),
						and(
							eq(graphProjectionReadiness.state, "catching_up"),
							eq(
								graphProjectionReadiness.reason,
								GRAPH_PROJECTION_OUTBOX_PENDING_REASON,
							),
						),
					),
					eq(graphProjectionReadiness.persistedWatermark, input.watermark),
					eq(graphProjectionReadiness.projectionEpoch, input.epoch),
					runningGuard,
					stableSnapshotGuard,
				),
			)
			.returning({
				organizationId: graphProjectionReadiness.organizationId,
			}),
		db
			.update(graphProjectionMaintenanceRuns)
			.set({
				status: "completed",
				result: input.result,
				error: null,
				completedAt: now,
				updatedAt: now,
			})
			.where(
				and(
					eq(graphProjectionMaintenanceRuns.id, input.id),
					eq(
						graphProjectionMaintenanceRuns.runtimeEnvironment,
						input.runtimeEnvironment,
					),
					eq(
						graphProjectionMaintenanceRuns.organizationId,
						input.organizationId,
					),
					eq(graphProjectionMaintenanceRuns.status, "running"),
					stableSnapshotGuard,
					sql`EXISTS (
						SELECT 1
						FROM ${graphProjectionReadiness} AS readiness
						WHERE readiness.organization_id = ${input.organizationId}
							AND readiness.persisted_watermark = ${input.watermark}
							AND readiness.projection_epoch = ${input.epoch}
							AND readiness.gds_watermark = ${input.watermark}
							AND readiness.gds_epoch = ${input.epoch}
					)`,
				),
			)
			.returning({ id: graphProjectionMaintenanceRuns.id }),
	]);
	void readinessRows;
	return runRows.length === 1;
}

export async function writeGraphProjectionMaintenanceFailed(
	db: DbClient,
	runtimeEnvironment: GraphProjectionMaintenanceEnvironment,
	organizationId: string,
	id: string,
	error: string,
): Promise<void> {
	const now = new Date().toISOString();
	await db
		.update(graphProjectionMaintenanceRuns)
		.set({
			status: "failed",
			error,
			completedAt: now,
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
}

export async function writeGraphProjectionMaintenanceCanceled(
	db: DbClient,
	runtimeEnvironment: GraphProjectionMaintenanceEnvironment,
	organizationId: string,
	id: string,
): Promise<void> {
	const now = new Date().toISOString();
	await db
		.update(graphProjectionMaintenanceRuns)
		.set({
			status: "canceled",
			completedAt: now,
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
				eq(graphProjectionMaintenanceRuns.status, "cancel_requested"),
			),
		);
}
