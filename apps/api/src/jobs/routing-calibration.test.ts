import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import type { DbQueryClient } from "@tedix/db/query-client";
import { runRoutingCalibration } from "./routing-calibration";

const NOW = new Date("2026-12-19T04:53:00.000Z");
const DAY = "2026-12-10T00:00:00.000Z";

const scoring = (key: string, expectedSuccess: number) =>
	JSON.stringify({
		scoring: {
			chosen: key,
			choices: [
				{
					key: "other",
					tool: "claude",
					model: "opus",
					effort: null,
					expectedSuccess: 0.9,
				},
				{ key, tool: "codex", model: "gpt-5", effort: null, expectedSuccess },
			],
		},
	});

describe("runRoutingCalibration", () => {
	// The job now reads one organization at a time; offsets must stay with the
	// organization whose picks measured them, and an organization with no picks
	// left must still have its stale offset cleared.
	it("adjusts and clears offsets per organization on Postgres", async () => {
		const pg = await createMigratedPostgres();
		onTestFinished(pg.close);
		await pg.engine.exec(`SET session_replication_role = replica;
			INSERT INTO organizations (id, name, slug) VALUES ('org-a', 'A', 'a'), ('org-b', 'B', 'b');
			INSERT INTO routing_calibration_adjustments
				(id, organization_id, route, work_kind, action, success_offset, previous_success_offset, sample_count, reason, created_at)
				VALUES ('old-b', 'org-b', 'codex gpt-5', 'coding', 'adjusted', 0.1, 0, 4, 'earlier', '2026-12-01T00:00:00.000Z');`);
		for (let index = 0; index < 4; index++) {
			const id = `d${index}`;
			await pg.engine.query(
				`INSERT INTO routing_decisions (id, organization_id, mode, mode_source, status, offered, model, latency_ms, detail, created_at)
				 VALUES ($1, 'org-a', 'adaptive', 'default', 'ok', '[]', 'clef', 1, $2, $3)`,
				[id, scoring("k1", 0.5), DAY],
			);
			await pg.engine.query(
				`INSERT INTO work_attempt_outcomes (id, org_id, work_item_id, attempt_id, attempt_number, work_kind, risk_level, executor_type, executor_id, started_at, finished_at, outcome, metadata)
				 VALUES ($1, 'org-a', $1, $1, 1, 'coding', 'low', 'external_agent', 'runner', $2, $2, 'succeeded', $3)`,
				[id, DAY, JSON.stringify({ routing: { decisionId: id } })],
			);
		}
		await pg.engine.exec("SET session_replication_role = origin");

		const counts = await runRoutingCalibration(
			pg.db as unknown as DbQueryClient,
			{ CORE_STORE: "postgres" },
			NOW,
		);
		expect(counts).toMatchObject({ orgs: 1, rows: 1, adjusted: 1, cleared: 1 });
		const rows = await pg.engine.query<{
			organization_id: string;
			action: string;
			success_offset: number;
			sample_count: number;
		}>(
			`SELECT organization_id, action, success_offset, sample_count FROM routing_calibration_adjustments
			 WHERE id <> 'old-b' ORDER BY organization_id`,
		);
		expect(rows.rows).toMatchObject([
			{ organization_id: "org-a", action: "adjusted", sample_count: 4 },
			{ organization_id: "org-b", action: "cleared", success_offset: 0 },
		]);
		expect(rows.rows[0]!.success_offset).toBeGreaterThan(0);
	}, 120_000);
});
