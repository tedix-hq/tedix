import { WorkFleetControlTowerSchema } from "@tedix/api-contract/schemas/work-fleet";
import { expect, it } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { getWorkFleetProjection } from "./fleet";

it("reports overflow separately and summarizes only the first 5,000 rows by ID", async ({
	onTestFinished,
}) => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	const orgId = "fleet-test";
	const now = "2026-12-18T00:00:00.000Z";
	await engine.query(
		"INSERT INTO organizations(id,name,slug) VALUES ($1,'Fleet fixture',$1)",
		[orgId],
	);
	await engine.query(
		`INSERT INTO projects (id, org_id, key, name, created_at)
		SELECT id, $1, id, id, $2
		FROM (SELECT lpad(n::text, 4, '0') AS id FROM generate_series(0, 5000) AS n) AS project`,
		[orgId, now],
	);
	// The overflow row sorts last by ID but should appear first in a heap scan.
	const insertPools = (first: number, last: number, capacity: number) =>
		engine.query(
			`INSERT INTO work_resource_pools (id, org_id, resource_key, allocation_mode, capacity, created_at)
			SELECT id, $1, id, 'capacity', $2, $3
			FROM (SELECT lpad(n::text, 4, '0') AS id FROM generate_series($4::int, $5::int, -1) AS n) AS pool`,
			[orgId, capacity, now, first, last],
		);
	const insertBudgets = (first: number, last: number, limit: number) =>
		engine.query(
			`INSERT INTO work_budget_envelopes (id, org_id, scope_type, scope_id, limit_micros, reservation_micros, created_at)
			SELECT id, $1, 'project', id, $2, 0, $3
			FROM (SELECT lpad(n::text, 4, '0') AS id FROM generate_series($4::int, $5::int, -1) AS n) AS budget`,
			[orgId, limit, now, first, last],
		);
	await insertPools(5000, 5000, 100);
	await insertBudgets(5000, 5000, 0);
	await insertPools(4999, 1, 1);
	await insertBudgets(4999, 1, 1);
	// An unordered index scan could accidentally return the expected ID order.
	await engine.exec(`
		SET enable_indexscan = off;
		SET enable_indexonlyscan = off;
		SET enable_bitmapscan = off;
	`);
	const read = async () =>
		WorkFleetControlTowerSchema.parse(
			await getWorkFleetProjection(db, { orgId, now }),
		);

	const exact = await read();
	expect(exact.resources).toMatchObject({ truncated: false, poolCount: 5000 });
	expect(exact.budgets).toMatchObject({
		truncated: false,
		envelopeCount: 5000,
	});

	await insertPools(0, 0, 1);
	const poolsOverflow = await read();
	expect(poolsOverflow.resources).toMatchObject({
		truncated: true,
		poolCount: 5000,
		totalCapacity: 5000,
	});
	expect(poolsOverflow.budgets?.truncated).toBe(false);

	await insertBudgets(0, 0, 1);
	const bothOverflow = await read();
	expect(bothOverflow.budgets).toMatchObject({
		truncated: true,
		envelopeCount: 5000,
		byScope: { project: { limitMicros: 5000, exhaustedEnvelopeCount: 0 } },
	});
	expect(bothOverflow.attention.exhaustedBudgets).toBe(0);
});
