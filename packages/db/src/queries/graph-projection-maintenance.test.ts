import { createMigratedPostgres } from "../test/test-postgres";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import {
	cancelGraphProjectionMaintenance,
	commitGraphProjectionMaintenanceGdsSuccess,
	GraphProjectionMaintenanceIdempotencyError,
	getGraphProjectionMaintenanceRun,
	listActiveGraphProjectionMaintenanceRuns,
	markGraphProjectionMaintenanceRunning,
	requestGraphProjectionMaintenanceCancel,
	reserveGraphProjectionMaintenanceRun,
} from "./graph-projection-maintenance";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'Example', 'example');
		INSERT INTO graph_projection_consumers
			(organization_id, last_projected_sequence) VALUES ('org-1', 42);
		INSERT INTO graph_projection_readiness (
			organization_id, state, projection_epoch, persisted_watermark,
			gds_watermark, updated_at
		) VALUES ('org-1', 'ready', 'epoch-1', 42, 0, '2026-07-28T00:00:00.000Z');
	`);
	return { db, engine };
}

const reservation = {
	id: "graph-gds-run-1",
	runtimeEnvironment: "production" as const,
	organizationId: "org-1",
	operation: "gds_refresh" as const,
	idempotencyKey: "stable-key-1",
	requestFingerprint: "gds_refresh:v1",
};

describe("graph projection maintenance lifecycle", () => {
	it("deduplicates within one environment and rejects fingerprint drift", async () => {
		const { db } = await fixture();
		const first = await reserveGraphProjectionMaintenanceRun(db, reservation);
		const replay = await reserveGraphProjectionMaintenanceRun(db, reservation);

		expect(first.deduplicated).toBe(false);
		expect(replay.deduplicated).toBe(true);
		expect(replay.run.id).toBe(first.run.id);
		await expect(
			reserveGraphProjectionMaintenanceRun(db, {
				...reservation,
				id: "graph-gds-run-2",
				requestFingerprint: "gds_refresh:v2",
			}),
		).rejects.toBeInstanceOf(GraphProjectionMaintenanceIdempotencyError);
	});

	it("fences task lookup and idempotency by environment and organization", async () => {
		const { db } = await fixture();
		await reserveGraphProjectionMaintenanceRun(db, reservation);

		await expect(
			getGraphProjectionMaintenanceRun(
				db,
				"production",
				"org-1",
				reservation.id,
			),
		).resolves.toMatchObject({ id: reservation.id });
		await expect(
			getGraphProjectionMaintenanceRun(db, "staging", "org-1", reservation.id),
		).resolves.toBeNull();
		await expect(
			getGraphProjectionMaintenanceRun(
				db,
				"production",
				"org-2",
				reservation.id,
			),
		).resolves.toBeNull();
	});

	it("bounds the active run list and breaks timestamp ties by descending ID", async () => {
		const { db, engine } = await fixture();
		const insert = `
			INSERT INTO graph_projection_maintenance_runs (
				id, runtime_environment, organization_id, operation, idempotency_key,
				request_fingerprint, workflow_id, created_at, updated_at
			) VALUES ($1, 'production', 'org-1', 'gds_refresh', $2, 'gds_refresh:v1', $3, $4, $5)
		`;
		for (let index = 0; index <= 100; index++) {
			const id = `run-${String(index).padStart(3, "0")}`;
			const timestamp =
				index === 0 ? "2026-07-29T00:00:00.000Z" : "2026-07-28T00:00:00.000Z";
			await engine.query(insert, [id, id, id, timestamp, timestamp]);
		}

		const bounded = await listActiveGraphProjectionMaintenanceRuns(
			db,
			"production",
			"org-1",
			101,
		);
		expect(bounded).toHaveLength(100);
		expect(bounded.slice(0, 3).map((run) => run.id)).toEqual([
			"run-000",
			"run-100",
			"run-099",
		]);
		await expect(
			listActiveGraphProjectionMaintenanceRuns(db, "production", "org-1", 0),
		).resolves.toEqual(bounded.slice(0, 1));
		await expect(
			listActiveGraphProjectionMaintenanceRuns(db, "production", "org-1"),
		).resolves.toEqual(bounded.slice(0, 25));
	});

	it("lets cancellation win before the terminal freshness transaction", async () => {
		const { db, engine } = await fixture();
		await reserveGraphProjectionMaintenanceRun(db, reservation);
		await markGraphProjectionMaintenanceRunning(
			db,
			"production",
			reservation.organizationId,
			reservation.id,
		);
		await requestGraphProjectionMaintenanceCancel(
			db,
			"production",
			reservation.organizationId,
			reservation.id,
			"operator request",
		);

		await expect(
			commitGraphProjectionMaintenanceGdsSuccess(db, {
				runtimeEnvironment: "production",
				organizationId: reservation.organizationId,
				id: reservation.id,
				watermark: 42,
				epoch: "epoch-1",
				result: { operation: "gds_refresh", watermark: 42, epoch: "epoch-1" },
			}),
		).resolves.toBe(false);
		await cancelGraphProjectionMaintenance(
			db,
			"production",
			reservation.organizationId,
			reservation.id,
		);
		await expect(
			getGraphProjectionMaintenanceRun(
				db,
				"production",
				reservation.organizationId,
				reservation.id,
			),
		).resolves.toMatchObject({ status: "canceled" });
		expect(
			(
				await engine.query(
					"SELECT gds_watermark::int, gds_epoch FROM graph_projection_readiness WHERE organization_id = $1",
					["org-1"],
				)
			).rows[0],
		).toEqual({ gds_watermark: 0, gds_epoch: null });
	});

	it("rejects terminal success when a newer outbox event races verification", async () => {
		const { db, engine } = await fixture();
		await reserveGraphProjectionMaintenanceRun(db, reservation);
		await markGraphProjectionMaintenanceRunning(
			db,
			"production",
			reservation.organizationId,
			reservation.id,
		);
		await engine.query(
			"INSERT INTO graph_projection_outbox (sequence, organization_id, event_id, entity_kind, entity_id, operation) VALUES ($1, $2, 'event', 'fact', 'fact-1', 'upsert')",
			[43, "org-1"],
		);

		await expect(
			commitGraphProjectionMaintenanceGdsSuccess(db, {
				runtimeEnvironment: "production",
				organizationId: "org-1",
				id: reservation.id,
				watermark: 42,
				epoch: "epoch-1",
				result: { operation: "gds_refresh" },
			}),
		).resolves.toBe(false);
		expect(
			(
				await engine.query(
					"SELECT gds_watermark::int, gds_epoch FROM graph_projection_readiness WHERE organization_id = $1",
					["org-1"],
				)
			).rows[0],
		).toEqual({ gds_watermark: 0, gds_epoch: null });
		await expect(
			getGraphProjectionMaintenanceRun(
				db,
				"production",
				"org-1",
				reservation.id,
			),
		).resolves.toMatchObject({ status: "running" });
	});

	it("publishes the exact stable GDS stamp and completed receipt together", async () => {
		const { db, engine } = await fixture();
		await reserveGraphProjectionMaintenanceRun(db, reservation);
		await markGraphProjectionMaintenanceRunning(
			db,
			"production",
			reservation.organizationId,
			reservation.id,
		);

		await expect(
			commitGraphProjectionMaintenanceGdsSuccess(db, {
				runtimeEnvironment: "production",
				organizationId: reservation.organizationId,
				id: reservation.id,
				watermark: 42,
				epoch: "epoch-1",
				result: {
					operation: "gds_refresh",
					organizationId: "org-1",
					watermark: 42,
					epoch: "epoch-1",
				},
			}),
		).resolves.toBe(true);
		await expect(
			getGraphProjectionMaintenanceRun(
				db,
				"production",
				reservation.organizationId,
				reservation.id,
			),
		).resolves.toMatchObject({
			status: "completed",
			result: {
				operation: "gds_refresh",
				watermark: 42,
				epoch: "epoch-1",
			},
		});
		expect(
			(
				await engine.query(
					"SELECT gds_watermark::int, gds_epoch FROM graph_projection_readiness WHERE organization_id = $1",
					["org-1"],
				)
			).rows[0],
		).toEqual({ gds_watermark: 42, gds_epoch: "epoch-1" });
	});
});
