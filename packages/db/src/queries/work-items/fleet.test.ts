import { DatabaseSync } from "node:sqlite";
import { WorkFleetControlTowerSchema } from "@tedix/api-contract/schemas/work-fleet";
import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import {
	workAdmissions,
	workBudgetEnvelopes,
	workBudgetReservations,
	workResourcePools,
	workResourceReservations,
} from "../../schema/work-factory";
import { workApprovalProposals } from "../../schema/work-approvals";
import { workInteractions } from "../../schema/work-interactions";
import { workAttempts } from "../../schema/work-attempts";
import { workItems } from "../../schema/work-items";
import { createD1Facade } from "../../test/d1-facade";
import { tableDdl } from "../../test/schema-ddl";
import { getWorkFleetProjection } from "./fleet";

it("reports overflow separately and summarizes only the first 5,000 rows by ID", async () => {
	using sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA reverse_unordered_selects = ON");
	for (const table of [
		workItems,
		workAttempts,
		workAdmissions,
		workApprovalProposals,
		workInteractions,
		workResourcePools,
		workResourceReservations,
		workBudgetEnvelopes,
		workBudgetReservations,
	]) {
		sqlite.exec(tableDdl(table, { foreignKeys: false }).join(";"));
	}
	const db = createDbQueryClient(createD1Facade(sqlite));
	const orgId = "fleet-test";
	const now = "2026-12-18T00:00:00.000Z";
	const pool = sqlite.prepare(
		"INSERT INTO work_resource_pools (id, org_id, resource_key, allocation_mode, capacity, created_at) VALUES (?, ?, ?, 'capacity', ?, ?)",
	);
	const budget = sqlite.prepare(
		"INSERT INTO work_budget_envelopes (id, org_id, scope_type, scope_id, limit_micros, reservation_micros, created_at) VALUES (?, ?, 'project', ?, ?, 0, ?)",
	);
	for (let i = 5000; i >= 1; i--) {
		const id = String(i).padStart(4, "0");
		pool.run(id, orgId, id, 1, now);
		budget.run(id, orgId, id, 1, now);
	}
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

	pool.run("5001", orgId, "5001", 100, now);
	const poolsOverflow = await read();
	expect(poolsOverflow.resources).toMatchObject({
		truncated: true,
		poolCount: 5000,
		totalCapacity: 5000,
	});
	expect(poolsOverflow.budgets.truncated).toBe(false);

	budget.run("5001", orgId, "5001", 0, now);
	const bothOverflow = await read();
	expect(bothOverflow.budgets).toMatchObject({
		truncated: true,
		envelopeCount: 5000,
		byScope: { project: { limitMicros: 5000, exhaustedEnvelopeCount: 0 } },
	});
	expect(bothOverflow.attention.exhaustedBudgets).toBe(0);
});
