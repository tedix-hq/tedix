import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { billingProviderCostEvidenceVersions } from "../schema/billing-provider-costs";
import { createDbClient, type DbClient } from "../client";
import { tediCallCosts } from "../schema/tedi-usage";
import { createD1Facade } from "../test/d1-facade";
import { schemaDdl } from "../test/schema-ddl";
import { getCallCostBreakdowns, getCallCostTotals } from "./tedi-usage-reports";

describe("getCallCostBreakdowns", () => {
	it("adds up to the totals however many rows the window holds", async () => {
		const sqlite = new DatabaseSync(":memory:");
		sqlite.exec("PRAGMA foreign_keys = OFF;");
		sqlite.exec(schemaDdl(tediCallCosts, billingProviderCostEvidenceVersions));
		const db = createDbClient(createD1Facade(sqlite)) as DbClient;
		const insert = sqlite.prepare(
			`INSERT INTO tedi_call_costs (
				id, tedi_id, org_id, gateway_log_id, gateway_id, snapshot_at, model,
				provider, session_type, source, input_tokens, output_tokens,
				cache_read_tokens, cache_write_tokens, total_tokens,
				estimated_cost_usd, session_count, success, cached, data_quality,
				cost_basis
			) VALUES (?, 'tedi-1', 'org-1', ?, 'gw', ?, ?, 'azure-openai', 'tedi', ?,
				10, 5, 0, 0, 15, ?, 1, 1, 0, 'ok', 'legacy_estimate')`,
		);
		// More rows than the old per-window read cap (300 per day).
		const rows = 700;
		for (let i = 0; i < rows; i++) {
			insert.run(
				`cost-${i}`,
				`log-${i}`,
				new Date(Date.now() - (i + 1) * 60_000).toISOString(),
				i % 3 === 0 ? "model-a" : "model-b",
				i % 2 === 0 ? "gateway" : "voice",
				0.01,
			);
		}

		const from = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
		const to = new Date().toISOString();
		const totals = await getCallCostTotals(db, "tedi-1", { from, to });
		const { models, sources } = await getCallCostBreakdowns(db, "tedi-1", {
			from,
			to,
		});

		expect(totals.callCount).toBe(rows);
		expect(models.map((m) => m.model).sort()).toEqual(["model-a", "model-b"]);
		expect(sources).toHaveLength(2);
		for (const group of [models, sources]) {
			expect(group.reduce((n, g) => n + g.rowCount, 0)).toBe(totals.callCount);
			expect(group.reduce((n, g) => n + g.totalTokens, 0)).toBe(
				totals.totalTokens,
			);
			expect(group.reduce((n, g) => n + g.knownSubtotalUsd, 0)).toBeCloseTo(
				totals.knownSubtotalUsd,
			);
		}
		expect(models.reduce((n, m) => n + m.inputTokens, 0)).toBe(
			totals.inputTokens,
		);
	});
	it("tells a person's turns from background work that is also stored as operator", async () => {
		const sqlite = new DatabaseSync(":memory:");
		sqlite.exec("PRAGMA foreign_keys = OFF;");
		sqlite.exec(schemaDdl(tediCallCosts, billingProviderCostEvidenceVersions));
		const db = createDbClient(createD1Facade(sqlite)) as DbClient;
		const insert = sqlite.prepare(
			`INSERT INTO tedi_call_costs (
				id, tedi_id, org_id, gateway_log_id, gateway_id, snapshot_at, model,
				provider, session_type, source, run_id, work_item_id, input_tokens,
				output_tokens, total_tokens, estimated_cost_usd, session_count, success,
				cached, data_quality, cost_basis
			) VALUES (?, 'tedi-1', 'org-1', ?, 'gw', ?, 'm', 'azure-openai', ?, ?, ?, ?,
				10, 5, 15, 0.01, 1, 1, 0, 'ok', 'legacy_estimate')`,
		);
		const at = new Date().toISOString();
		const operator = "ai-gateway-log:operator";
		const calls: Array<[number, string, string, string | null, string | null]> =
			[
				[4, "tedi", operator, "tedi-1:chat:turn-1", null],
				[
					3,
					"tedi",
					operator,
					"tedi-1:mcp:commitments_org_tedi_work_event_1",
					"system:mcp",
				],
				[2, "tedi", operator, "tedi-1:mcp:home-run", "work-1"],
				[1, "tedi", operator, null, "system:mcp"],
				[5, "tedi", "ai-gateway-log:automation", "tedi-1:mcp:cron_x", null],
				[
					6,
					"tedi_observer",
					"ai-gateway-log:observer",
					null,
					"system:observer",
				],
				[7, "tedi", "provider-response:runtime:skill-ranking", null, null],
			];
		let n = 0;
		for (const [count, sessionType, source, runId, workItemId] of calls)
			for (let i = 0; i < count; i++, n++)
				insert.run(
					`c-${n}`,
					`l-${n}`,
					at,
					sessionType,
					source,
					runId,
					workItemId,
				);

		const { callers } = await getCallCostBreakdowns(db, "tedi-1", {});
		expect(
			Object.fromEntries(
				callers.map((c) => [c.caller, [c.callCount, c.background]]),
			),
		).toEqual({
			operator: [4, false],
			"wake:commitments": [3, true],
			"delegated-work": [2, false],
			system: [1, true],
			schedule: [5, false],
			observer: [6, true],
			"runtime:skill-ranking": [7, true],
		});
	});
});
