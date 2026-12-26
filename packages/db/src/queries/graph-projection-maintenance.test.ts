import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	cancelGraphProjectionMaintenance,
	commitGraphProjectionMaintenanceGdsSuccess,
	getGraphGdsRefreshedAt,
	getGraphProjectionMaintenanceRun,
	getLatestGraphGdsRefreshRun,
	GraphProjectionMaintenanceIdempotencyError,
	keepFirstGraphProjectionMaintenanceError,
	listActiveGraphProjectionMaintenanceRuns,
	markGraphProjectionMaintenanceRunning,
	requestGraphProjectionMaintenanceCancel,
	reserveGraphProjectionMaintenanceRun,
} from "./graph-projection-maintenance";
import {
	clearGraphProjectionGdsStamp,
	getGraphProjectionReadState,
} from "./graph-projection/readiness";

const reservation = {
	id: "graph-gds-run-1",
	runtimeEnvironment: "production" as const,
	organizationId: "org-1",
	operation: "gds_refresh" as const,
	idempotencyKey: "stable-key-1",
	requestFingerprint: "gds_refresh:v1",
};
const { id, runtimeEnvironment, organizationId, operation } = reservation;
const scope = [runtimeEnvironment, organizationId] as const;
const runKey = [...scope, id] as const;
const receipt = { operation, organizationId, watermark: 42, epoch: "epoch-1" };
const leaseToken = "gds-lease";
const success = {
	leaseToken,
	id,
	runtimeEnvironment,
	organizationId,
	watermark: receipt.watermark,
	epoch: receipt.epoch,
	result: receipt,
};
const unstamped = { gdsWatermark: 0, gdsEpoch: null };

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'Example', 'example')",
	);
	return { db, engine };
}

async function runningFixture() {
	const { db, engine } = await fixture();
	await engine.exec(`
		INSERT INTO graph_projection_consumers
			(organization_id, last_projected_sequence, lease_token, lease_until)
			VALUES ('org-1', 42, '${leaseToken}', '2999-01-01T00:00:00.000Z');
		INSERT INTO graph_projection_readiness (
			organization_id, state, projection_epoch, persisted_watermark,
			gds_watermark, updated_at
		) VALUES ('org-1', 'ready', 'epoch-1', 42, 0, '2026-07-28T00:00:00.000Z');
	`);
	await reserveGraphProjectionMaintenanceRun(db, reservation);
	await markGraphProjectionMaintenanceRunning(db, ...runKey);
	return { db, engine };
}

describe("graph projection maintenance lifecycle", () => {
	it("reuses the original run for a replay and rejects fingerprint drift", async () => {
		const { db } = await fixture();
		const retry = { ...reservation, id: "graph-gds-run-2" };

		await expect(
			reserveGraphProjectionMaintenanceRun(db, reservation),
		).resolves.toMatchObject({ deduplicated: false });
		await expect(
			reserveGraphProjectionMaintenanceRun(db, retry),
		).resolves.toMatchObject({ deduplicated: true, run: { id } });
		await expect(
			reserveGraphProjectionMaintenanceRun(db, {
				...retry,
				requestFingerprint: "gds_refresh:v2",
			}),
		).rejects.toBeInstanceOf(GraphProjectionMaintenanceIdempotencyError);
	});

	it("fences task lookup by environment and organization", async () => {
		const { db } = await fixture();
		await reserveGraphProjectionMaintenanceRun(db, reservation);

		await expect(
			getGraphProjectionMaintenanceRun(db, "staging", organizationId, id),
		).resolves.toBeNull();
		await expect(
			getGraphProjectionMaintenanceRun(db, runtimeEnvironment, "org-2", id),
		).resolves.toBeNull();
	});

	it("bounds the active run list and breaks timestamp ties by descending ID", async () => {
		const { db, engine } = await fixture();
		for (let index = 0; index <= 100; index++) {
			const runId = `run-${String(index).padStart(3, "0")}`;
			const timestamp =
				index === 0 ? "2026-07-29T00:00:00.000Z" : "2026-07-28T00:00:00.000Z";
			await engine.query(
				`
				INSERT INTO graph_projection_maintenance_runs (
					id, runtime_environment, organization_id, operation, idempotency_key,
					request_fingerprint, workflow_id, created_at, updated_at
				) VALUES ($1, 'production', 'org-1', 'gds_refresh', $1, 'gds_refresh:v1', $1, $2, $2)
			`,
				[runId, timestamp],
			);
		}

		const bounded = await listActiveGraphProjectionMaintenanceRuns(
			db,
			...scope,
			101,
		);
		expect(bounded).toHaveLength(100);
		expect(bounded.slice(0, 3).map((run) => run.id)).toEqual([
			"run-000",
			"run-100",
			"run-099",
		]);
		await expect(
			listActiveGraphProjectionMaintenanceRuns(db, ...scope, 0),
		).resolves.toHaveLength(1);
		await expect(
			listActiveGraphProjectionMaintenanceRuns(db, ...scope),
		).resolves.toHaveLength(25);
	});

	it("lets cancellation win without publishing a freshness stamp", async () => {
		const { db } = await runningFixture();
		await requestGraphProjectionMaintenanceCancel(
			db,
			...runKey,
			"operator request",
		);

		await expect(
			commitGraphProjectionMaintenanceGdsSuccess(db, success),
		).resolves.toBe(false);
		await expect(
			cancelGraphProjectionMaintenance(db, ...runKey),
		).resolves.toMatchObject({ status: "canceled" });
		await expect(
			getGraphProjectionReadState(db, organizationId),
		).resolves.toMatchObject(unstamped);
	});

	it.each([
		[
			"cursor",
			"UPDATE graph_projection_consumers SET last_projected_sequence = 43",
		],
		[
			"epoch",
			"UPDATE graph_projection_readiness SET projection_epoch = 'epoch-2'",
		],
		[
			"readiness reason",
			"UPDATE graph_projection_readiness SET state = 'catching_up', reason = 'baseline_repair:next'",
		],
		[
			"parity",
			"UPDATE graph_projection_readiness SET state = 'catching_up', reason = 'outbox_backlog:1@42/43,fact_parity_failed'",
		],
		[
			"lease owner",
			"UPDATE graph_projection_consumers SET lease_token = 'other'",
		],
		[
			"lease expiry",
			"UPDATE graph_projection_consumers SET lease_until = '2000-01-01T00:00:00.000Z'",
		],
	])("rejects terminal success when the %s moved", async (_name, move) => {
		const { db, engine } = await runningFixture();
		await engine.exec(move);

		await expect(
			commitGraphProjectionMaintenanceGdsSuccess(db, success),
		).resolves.toBe(false);
		await expect(
			getGraphProjectionMaintenanceRun(db, ...runKey),
		).resolves.toMatchObject({ status: "running" });
		await expect(
			getGraphProjectionReadState(db, organizationId),
		).resolves.toMatchObject(unstamped);
	});

	it("keeps the first error of a running run until it succeeds", async () => {
		const { db } = await runningFixture();
		for (const error of ["GDS unavailable", "projection busy"]) {
			await keepFirstGraphProjectionMaintenanceError(db, ...runKey, error);
		}
		await expect(
			getGraphProjectionMaintenanceRun(db, ...runKey),
		).resolves.toMatchObject({ status: "running", error: "GDS unavailable" });

		await commitGraphProjectionMaintenanceGdsSuccess(db, success);
		await expect(
			getGraphProjectionMaintenanceRun(db, ...runKey),
		).resolves.toMatchObject({ status: "completed", error: null });
	});

	it("publishes the stable GDS stamp and completed receipt together", async () => {
		const { db, engine } = await runningFixture();
		// A newer event that no drain has taken yet does not block the stamp.
		await engine.query(
			"INSERT INTO graph_projection_outbox (sequence, organization_id, event_id, entity_kind, entity_id, operation) VALUES ($1, $2, 'event', 'fact', 'fact-1', 'upsert')",
			[43, organizationId],
		);

		await clearGraphProjectionGdsStamp(db, organizationId);
		await expect(getGraphGdsRefreshedAt(db, ...scope)).resolves.toBeNull();

		await commitGraphProjectionMaintenanceGdsSuccess(db, success);
		const completed = await getGraphProjectionMaintenanceRun(db, ...runKey);
		expect(completed).toMatchObject({ status: "completed", result: receipt });
		await expect(getGraphGdsRefreshedAt(db, ...scope)).resolves.toBe(
			completed!.completedAt,
		);
		// The finished run stays readable for health.
		await expect(
			getLatestGraphGdsRefreshRun(db, ...scope),
		).resolves.toMatchObject({ id, status: "completed" });
		await expect(
			getGraphProjectionReadState(db, organizationId),
		).resolves.toMatchObject({
			gdsWatermark: 42,
			gdsEpoch: "epoch-1",
			// The waiting update's mark stays.
			state: "catching_up",
			reason: "outbox_backlog_pending",
		});
	});
});
